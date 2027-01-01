import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it } from "node:test";
import { Settings } from "../src/config";
import { LeadDatabase } from "../src/db";
import { leadFromApi } from "../src/normalize";
import { runSync } from "../src/sync";
import {
  clinicAccountFromEnv,
  clinicSendMismatch,
  dailyJobExitCode,
  deliverPendingWelcomeEmails,
  EmailAccount,
  emailAccountFromEnv,
  isEmail,
  MailSender,
  OutboundMail,
  resolveWelcomeAccount,
  sendPendingWelcomeEmails,
  WelcomeDatabase,
  welcomeFromAddress,
} from "../src/welcome-email";
import { clinicForLead, MI_PAGE_ID, renderWelcome, SUNCITY_PAGE_ID } from "../src/welcome-template";

const account: EmailAccount = {
  senderName: "Clinic",
  emailAddress: "info@example.com",
  smtpHost: "smtp.example.com",
  smtpPort: 465,
  smtpUser: "info@example.com",
  smtpPass: "secret",
};

function lead(id: string, email: string, pageId: string | null, pageName: string | null) {
  const row = leadFromApi(
    {
      id,
      created_time: "2026-11-13T14:17:21+0000",
      field_data: [
        { name: "full_name", values: ["Ada Lovelace"] },
        { name: "email", values: [email] },
      ],
    },
    "Nov Dentures 2026",
  );
  row.pageId = pageId;
  row.pageName = pageName;
  return row;
}

describe("welcome templates", () => {
  it("picks the clinic from the page that produced the lead", () => {
    assert.equal(clinicForLead(SUNCITY_PAGE_ID, null)?.key, "suncity");
    assert.equal(clinicForLead(null, "Suncity Dental Care")?.key, "suncity");
    assert.equal(clinicForLead(MI_PAGE_ID, "Mi Dental Care")?.key, "mi");
    assert.equal(clinicForLead(MI_PAGE_ID, "Suncity Dental Care")?.key, "mi");
    assert.equal(clinicForLead("999", "Other Clinic"), null);
  });

  it("keeps each clinic's address and does not mix the two templates", () => {
    const suncity = renderWelcome(clinicForLead(SUNCITY_PAGE_ID, "Suncity Dental Care")!);
    const mi = renderWelcome(clinicForLead(MI_PAGE_ID, "Mi Dental Care")!);
    assert.equal(suncity.subject, "Welcome to Suncity Dental Care");
    assert.match(suncity.html, /2761 Markham Road, Unit B9, Scarborough, ON M1X 0A4/);
    assert.match(suncity.html, /www\.suncitydentalcare\.ca/);
    assert.doesNotMatch(suncity.html, /Finch Avenue/);
    assert.match(suncity.text, /CALL US TODAY 416-291-4440/);
    assert.equal(mi.subject, "Welcome to Mi Dental Care");
    assert.match(mi.html, /200 Finch Avenue West, Suite 104, North York, ON M2R 3W4/);
    assert.match(mi.html, /www\.midentalcare\.ca/);
    assert.doesNotMatch(mi.html, /Markham Road/);
    assert.match(mi.html, /Canadian Dental Care Plan \(CDCP\)/);
    assert.ok(suncity.attachments[0]?.path.endsWith("suncity-logo.png"));
    assert.ok(mi.attachments[0]?.path.endsWith("mi-logo.png"));
  });
});

describe("welcome delivery", () => {
  it("sends one email per address and clinic, then does not send it again", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("sun-2", "Ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("mi-1", "ada@example.com", MI_PAGE_ID, "Mi Dental Care"));
    database.upsertLead(lead("bad", "not-an-email", MI_PAGE_ID, "Mi Dental Care"));
    database.upsertLead(lead("other", "pat@example.com", "999", "Other Clinic"));
    const sent: string[] = [];
    const mailer: MailSender = {
      async send(message) {
        sent.push(`${message.subject}|${message.to}`);
      },
    };
    const first = await sendPendingWelcomeEmails(database, mailer, account, { pauseMs: 0 });
    assert.deepEqual(sent.sort(), ["Welcome to Mi Dental Care|ada@example.com", "Welcome to Suncity Dental Care|ada@example.com"]);
    assert.equal(first.sent, 2);
    assert.equal(first.skipped, 1);
    assert.equal(first.unresolved, 1);
    assert.equal(database.getLead("sun-1")?.page_name, "Suncity Dental Care");
    const second = await sendPendingWelcomeEmails(database, mailer, account, { pauseMs: 0 });
    assert.equal(second.sent, 0);
    assert.equal(second.pending, 1);
    assert.equal(second.unresolved, 1);
    assert.equal(sent.length, 2);
    database.close();
  });

  it("keeps retrying a failed welcome on the next run", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-fail-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    let calls = 0;
    const mailer: MailSender = {
      async send() {
        calls += 1;
        throw new Error("mailbox unavailable secret");
      },
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const result = await sendPendingWelcomeEmails(database, mailer, account, { pauseMs: 0 });
      assert.equal(result.failed, 1);
      assert.equal(result.pending, 1);
    }
    assert.equal(calls, 18);
    const stored = database.getLead("sun-1");
    assert.equal(stored?.email, "ada@example.com");
    const welcome = database["db"].prepare("SELECT status, attempts, error FROM welcome_emails WHERE lead_id = ?").get("sun-1") as {
      status: string;
      attempts: number;
      error: string;
    };
    assert.equal(welcome.status, "failed");
    assert.equal(welcome.attempts, 6);
    assert.match(welcome.error, /mailbox unavailable \[hidden\]/);
    assert.doesNotMatch(welcome.error, /secret/);
    assert.deepEqual(database.listPendingWelcomeLeads().map((row) => row.id), ["sun-1"]);
    database.close();
  });
});

const SERVICES = [
  "Dental exams and cleanings",
  "Braces and orthodontics",
  "Dental implants",
  "Cosmetic dentistry",
  "Family dentistry",
  "Canadian Dental Care Plan (CDCP)",
];

describe("welcome template copy", () => {
  it("includes every line from both clinic sheets and the matching logo", () => {
    for (const [pageId, name, address, site, color, logo] of [
      [SUNCITY_PAGE_ID, "Suncity Dental Care", "2761 Markham Road, Unit B9, Scarborough, ON M1X 0A4", "https://www.suncitydentalcare.ca", "#f98900", "suncity-logo.png"],
      [MI_PAGE_ID, "Mi Dental Care", "200 Finch Avenue West, Suite 104, North York, ON M2R 3W4", "https://www.midentalcare.ca", "#6038a8", "mi-logo.png"],
    ] as const) {
      const mail = renderWelcome(clinicForLead(pageId, name)!);
      assert.equal(mail.subject, `Welcome to ${name}`);
      assert.match(mail.html, /Hello!/);
      assert.match(mail.html, /Thank you for reaching out to us through Facebook/);
      assert.match(mail.html, /Your Smile\. Our Priority\./);
      assert.match(mail.html, /CALL US TODAY/);
      assert.match(mail.html, /tel:\+14162914440/);
      assert.match(mail.html, /416-291-4440/);
      assert.match(mail.html, /Tuesday - Saturday {2}\| {2}10:30 AM - 5:30 PM/);
      assert.match(mail.html, /New Patients Welcome/);
      assert.match(mail.html, new RegExp(`${name} Team`));
      assert.match(mail.html, /cid:clinic-logo/);
      assert.match(mail.html, new RegExp(color.replace("#", "")));
      for (const service of SERVICES) assert.match(mail.html, new RegExp(service.replace(/[()]/g, "\\$&")));
      assert.match(mail.html, new RegExp(address.replace(/[.*]/g, "\\$&")));
      assert.match(mail.html, new RegExp(site.replace(/[.]/g, "\\.")));
      assert.match(mail.text, new RegExp(address.replace(/[.*]/g, "\\$&")));
      assert.equal(mail.attachments.length, 1);
      assert.equal(mail.attachments[0].cid, "clinic-logo");
      assert.ok(mail.attachments[0].path.endsWith(logo));
      assert.ok(statSync(mail.attachments[0].path).size > 1000);
    }
  });

  it("routes by page id first, then by the page name", () => {
    assert.equal(clinicForLead(` ${SUNCITY_PAGE_ID} `, "Mi Dental Care")?.key, "suncity");
    assert.equal(clinicForLead("", "  SUNCITY dental care ")?.key, "suncity");
    assert.equal(clinicForLead("", "MI DENTAL CARE")?.key, "mi");
    assert.equal(clinicForLead("", "midentalcare"), null);
    assert.equal(clinicForLead("", "Mi Dental Care at Suncity"), null);
    assert.equal(clinicForLead("", "My Dental"), null);
    assert.equal(clinicForLead(null, null), null);
    assert.equal(clinicForLead("1050348698156106", "")?.name, "Suncity Dental Care");
    assert.equal(clinicForLead("312802658575239", "")?.websiteLabel, "www.midentalcare.ca");
  });
});

describe("sender address", () => {
  const keys = [
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "SMTP_PASS",
    "SMTP_FROM",
    "SMTP_FROM_NAME",
    "SUNCITY_SMTP_HOST",
    "SUNCITY_SMTP_PORT",
    "SUNCITY_SMTP_USER",
    "SUNCITY_SMTP_PASSWORD",
    "SUNCITY_SMTP_FROM",
    "SUNCITY_SMTP_FROM_NAME",
    "MI_SMTP_HOST",
    "MI_SMTP_PORT",
    "MI_SMTP_USER",
    "MI_SMTP_PASSWORD",
    "MI_SMTP_FROM",
    "MI_SMTP_FROM_NAME",
  ];

  function withoutSmtp(work: () => void) {
    const saved = new Map(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    try {
      work();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it("uses the saved mailbox address when SMTP_FROM is empty", () => {
    withoutSmtp(() => {
      assert.equal(welcomeFromAddress(), "");
      assert.equal(emailAccountFromEnv(), null);
      const resolved = resolveWelcomeAccount({ ...account, emailAddress: "other@example.com", smtpUser: "login@example.com" });
      assert.equal(resolved?.emailAddress, "other@example.com");
      assert.equal(resolved?.smtpUser, "login@example.com");
      assert.equal(resolved?.smtpPass, account.smtpPass);
      assert.equal(resolveWelcomeAccount(null), null);
    });
  });

  it("uses SMTP_FROM when it is set and ignores a partial SMTP env", () => {
    withoutSmtp(() => {
      process.env.SMTP_FROM = " desk@example.com ";
      assert.equal(welcomeFromAddress(), "desk@example.com");
      assert.equal(emailAccountFromEnv(), null);
      process.env.SMTP_HOST = "smtp.example.com";
      process.env.SMTP_USER = "login@example.com";
      process.env.SMTP_PASSWORD = "pw";
      process.env.SMTP_PORT = "587";
      const configured = emailAccountFromEnv();
      assert.equal(configured?.smtpPort, 587);
      assert.equal(configured?.smtpUser, "login@example.com");
      assert.equal(resolveWelcomeAccount(account)?.emailAddress, "desk@example.com");
      assert.equal(resolveWelcomeAccount(account)?.smtpHost, "smtp.example.com");
    });
  });

  it("uses each clinic mailbox and ignores a mailbox with no password", () => {
    withoutSmtp(() => {
      process.env.SUNCITY_SMTP_HOST = "smtp.hostinger.com";
      process.env.SUNCITY_SMTP_PORT = "465";
      process.env.SUNCITY_SMTP_USER = "booking@suncitydentalcare.ca";
      process.env.SUNCITY_SMTP_FROM = "booking@suncitydentalcare.ca";
      process.env.SUNCITY_SMTP_FROM_NAME = "Sun City Dental Care";
      assert.equal(clinicAccountFromEnv("suncity"), null);
      process.env.SUNCITY_SMTP_PASSWORD = "suncity-secret";
      const suncity = clinicAccountFromEnv("suncity");
      assert.equal(suncity?.smtpHost, "smtp.hostinger.com");
      assert.equal(suncity?.smtpPort, 465);
      assert.equal(suncity?.smtpUser, "booking@suncitydentalcare.ca");
      assert.equal(suncity?.emailAddress, "booking@suncitydentalcare.ca");
      assert.equal(suncity?.senderName, "Sun City Dental Care");
      process.env.MI_SMTP_HOST = "smtp.hostinger.com";
      process.env.MI_SMTP_USER = "booking@midentalcare.ca";
      process.env.MI_SMTP_PASSWORD = "mi-secret";
      const mi = clinicAccountFromEnv("mi");
      assert.equal(mi?.emailAddress, "booking@midentalcare.ca");
      assert.equal(mi?.smtpHost, "smtp.hostinger.com");
      assert.equal(mi?.smtpPort, 465);
      assert.equal(mi?.senderName, "MI Dental Care");
      assert.notEqual(suncity?.smtpUser, mi?.smtpUser);
      process.env.MI_SMTP_PORT = "587";
      assert.equal(clinicAccountFromEnv("mi")?.smtpPort, 587);
    });
  });
});

describe("daily job result", () => {
  it("fails the job when sync or the welcome send fails, and skips mail while a sync is busy", () => {
    assert.equal(dailyJobExitCode("ok", null), 0);
    assert.equal(dailyJobExitCode("ok", undefined), 0);
    assert.equal(dailyJobExitCode("ok", "Welcome email failed for 1 address."), 1);
    assert.equal(dailyJobExitCode("ok", null, "WhatsApp welcome failed for 1 number."), 1);
    assert.equal(dailyJobExitCode("error", null), 1);
    assert.equal(dailyJobExitCode("busy", "should not send"), 0);
  });

  it("does not mark leads sent when no mailbox can be resolved", async () => {
    const saved: string[] = [];
    const database: WelcomeDatabase = {
      listPendingWelcomeLeads: () => [welcomeLead("1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care")],
      claimWelcomeLead: () => {
        throw new Error("should not claim");
      },
      saveWelcomeResult: () => {
        saved.push("saved");
      },
      loadEmailAccount: () => {
        throw new Error("shared mailbox must not be used");
      },
    };
    const names = ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_PASS", "SMTP_FROM"];
    const savedEnv = new Map(names.map((name) => [name, process.env[name]]));
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_USER = "shared@example.com";
    process.env.SMTP_PASSWORD = "shared-secret";
    process.env.SMTP_FROM = "shared@example.com";
    try {
      const result = await deliverPendingWelcomeEmails(database);
      assert.equal(result.pending, 1);
      assert.equal(result.sent, 0);
      assert.match(result.error ?? "", /No SMTP mailbox for Suncity Dental Care/);
      assert.deepEqual(saved, []);
    } finally {
      for (const [name, value] of savedEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("welcome delivery details", () => {
  it("puts the clinic name and sender address on the message that matches the page", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-from-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    const padded = lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care");
    padded.email = "  ada@example.com  ";
    database.upsertLead(padded);
    database.upsertLead(lead("mi-1", "bea@example.com", MI_PAGE_ID, "Mi Dental Care"));
    const sent: OutboundMail[] = [];
    const result = await sendPendingWelcomeEmails(database, capture(sent), account, { pauseMs: 0 });
    assert.equal(result.sent, 2);
    const suncity = sent.find((message) => message.subject.includes("Suncity"));
    const mi = sent.find((message) => message.subject.includes("Mi Dental"));
    assert.ok(suncity);
    assert.ok(mi);
    assert.equal(suncity?.from, '"Clinic" <info@example.com>');
    assert.equal(suncity?.replyTo, suncity?.from);
    assert.equal(suncity?.to, "ada@example.com");
    assert.match(suncity?.html ?? "", /Markham Road/);
    assert.doesNotMatch(suncity?.html ?? "", /Finch Avenue/);
    assert.equal(mi?.from, '"Clinic" <info@example.com>');
    assert.equal(mi?.to, "bea@example.com");
    assert.match(mi?.html ?? "", /Finch Avenue/);
    assert.doesNotMatch(mi?.html ?? "", /Markham Road/);
    assert.equal(suncity?.attachments[0].cid, "clinic-logo");
    assert.equal(database.getLead("sun-1")?.email, "  ada@example.com  ");
    assert.equal(database.getLead("sun-1")?.page_id, SUNCITY_PAGE_ID);
    database.close();
  });

  it("marks every duplicate lead sent after one email and leaves an unknown page untouched", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-dup-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("a", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("b", "ADA@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("c", "", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("d", "   ", MI_PAGE_ID, "Mi Dental Care"));
    database.upsertLead(lead("e", "pat@example.com", null, "Unknown Practice"));
    let calls = 0;
    await sendPendingWelcomeEmails(database, { async send() { calls += 1; } }, account, { pauseMs: 0 });
    assert.equal(calls, 1);
    assert.equal(welcomeStatus(database, "a")?.status, "sent");
    assert.equal(welcomeStatus(database, "b")?.status, "sent");
    assert.equal(welcomeStatus(database, "b")?.clinic, "suncity");
    assert.equal(welcomeStatus(database, "e"), undefined);
    assert.equal(database.listPendingWelcomeLeads().map((row) => row.id).join(), "e");
    database.close();
  });

  it("keeps a successful clinic sent when the other clinic fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-partial-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("mi-1", "bea@example.com", MI_PAGE_ID, "Mi Dental Care"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    const mailer: MailSender = {
      async send(message) {
        if (message.subject.includes("Mi")) throw new Error("temporary mailbox error");
      },
    };
    const first = await sendPendingWelcomeEmails(database, mailer, account, { pauseMs: 0 });
    assert.equal(first.sent, 1);
    assert.equal(first.failed, 1);
    assert.match(first.error ?? "", /Welcome email failed for 1 address/);
    assert.equal(welcomeStatus(database, "sun-1")?.status, "sent");
    assert.equal(welcomeStatus(database, "mi-1")?.status, "failed");
    const second = await sendPendingWelcomeEmails(database, { async send() {} }, account, { pauseMs: 0 });
    assert.equal(second.sent, 1);
    assert.equal(second.pending, 1);
    assert.equal(welcomeStatus(database, "mi-1")?.status, "sent");
    database.close();
  });

  it("does not send when the lead is already claimed", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-claim-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    const claimed = { id: "sun-1", email: "ada@example.com", fullName: null, pageId: SUNCITY_PAGE_ID, pageName: "Suncity Dental Care" };
    assert.equal(database.claimWelcomeLead(claimed, "suncity"), true);
    assert.equal(database.claimWelcomeLead(claimed, "suncity"), false);
    let calls = 0;
    const result = await sendPendingWelcomeEmails(database, { async send() { calls += 1; } }, account, { pauseMs: 0 });
    assert.equal(calls, 0);
    assert.equal(result.pending, 0);
    assert.equal(result.sent, 0);
    database.close();
  });

  it("sends a corrected address after an invalid one was skipped", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-fix-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "not-an-email", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    const skipped = await sendPendingWelcomeEmails(database, { async send() { throw new Error("should not send"); } }, account, { pauseMs: 0 });
    assert.equal(skipped.skipped, 1);
    assert.equal(welcomeStatus(database, "sun-1")?.status, "skipped");
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    let calls = 0;
    const sent = await sendPendingWelcomeEmails(database, { async send() { calls += 1; } }, account, { pauseMs: 0 });
    assert.equal(calls, 1);
    assert.equal(sent.sent, 1);
    assert.equal(welcomeStatus(database, "sun-1")?.status, "sent");
    assert.equal(welcomeStatus(database, "sun-1")?.email, "ada@example.com");
    database.close();
  });

  it("does not record a failure after the mailbox has accepted the message", async () => {
    const database: WelcomeDatabase = {
      listPendingWelcomeLeads: () => [welcomeLead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care")],
      claimWelcomeLead: () => true,
      saveWelcomeResult: (input) => {
        if (input.status === "sent") throw new Error("disk full secret");
      },
      loadEmailAccount: () => null,
    };
    const result = await sendPendingWelcomeEmails(database, { async send() {} }, account, { pauseMs: 0 });
    assert.equal(result.sent, 0);
    assert.equal(result.failed, 0);
    assert.match(result.error ?? "", /was not recorded/);
    assert.doesNotMatch(result.error ?? "", /secret/);
  });

  it("sends each page from its own mailbox and no other address", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-mailboxes-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("mi-1", "bea@example.com", MI_PAGE_ID, "Mi Dental Care"));
    const sent: OutboundMail[] = [];
    const result = await sendPendingWelcomeEmails(database, capture(sent), null, {
      pauseMs: 0,
      accountFor: (clinic) =>
        clinic === "suncity"
          ? { ...account, senderName: "Sun City Dental Care", emailAddress: "booking@suncitydentalcare.ca", smtpUser: "booking@suncitydentalcare.ca", smtpPass: "suncity-secret" }
          : { ...account, senderName: "MI Dental Care", emailAddress: "booking@midentalcare.ca", smtpUser: "booking@midentalcare.ca", smtpPass: "mi-secret" },
    });
    assert.equal(result.sent, 2);
    assert.equal(result.failed, 0);
    assert.deepEqual(sent.map((message) => message.to).sort(), ["ada@example.com", "bea@example.com"]);
    const suncity = sent.find((message) => message.to === "ada@example.com");
    const mi = sent.find((message) => message.to === "bea@example.com");
    assert.equal(suncity?.from, '"Sun City Dental Care" <booking@suncitydentalcare.ca>');
    assert.equal(suncity?.replyTo, suncity?.from);
    assert.match(suncity?.html ?? "", /Markham Road/);
    assert.doesNotMatch(suncity?.html ?? "", /Finch Avenue/);
    assert.equal(mi?.from, '"MI Dental Care" <booking@midentalcare.ca>');
    assert.equal(mi?.replyTo, mi?.from);
    assert.match(mi?.html ?? "", /Finch Avenue/);
    assert.doesNotMatch(mi?.html ?? "", /Markham Road/);
    database.close();
  });

  it("does not send a clinic template from the other clinic mailbox", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-crossed-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("mi-1", "ada@example.com", MI_PAGE_ID, "Mi Dental Care"));
    const sent: OutboundMail[] = [];
    const result = await sendPendingWelcomeEmails(database, capture(sent), null, {
      pauseMs: 0,
      accountFor: (clinic) =>
        clinic === "suncity"
          ? { ...account, senderName: "MI Dental Care", emailAddress: "booking@midentalcare.ca", smtpUser: "booking@midentalcare.ca" }
          : { ...account, senderName: "Sun City Dental Care", emailAddress: "booking@suncitydentalcare.ca", smtpUser: "booking@suncitydentalcare.ca" },
    });
    assert.equal(result.sent, 0);
    assert.equal(sent.length, 0);
    assert.match(result.error ?? "", /mailbox belongs to the other clinic/);
    assert.equal(welcomeStatus(database, "sun-1"), undefined);
    assert.equal(welcomeStatus(database, "mi-1"), undefined);
    assert.equal(database.listPendingWelcomeLeads().length, 2);
    const suncity = renderWelcome(clinicForLead(SUNCITY_PAGE_ID, "Suncity Dental Care")!);
    const mi = renderWelcome(clinicForLead(MI_PAGE_ID, "Mi Dental Care")!);
    assert.equal(clinicSendMismatch(clinicForLead(SUNCITY_PAGE_ID, "Mi Dental Care")!, suncity, "booking@suncitydentalcare.ca", "booking@suncitydentalcare.ca"), null);
    assert.match(clinicSendMismatch(clinicForLead(MI_PAGE_ID, "Mi Dental Care")!, suncity, "booking@midentalcare.ca", "booking@midentalcare.ca") ?? "", /template belongs to the other clinic/);
    assert.match(clinicSendMismatch(clinicForLead(SUNCITY_PAGE_ID, "Suncity Dental Care")!, mi, "booking@suncitydentalcare.ca", "booking@suncitydentalcare.ca") ?? "", /template belongs to the other clinic/);
    database.close();
  });

  it("sends only the clinic with a password and leaves the other lead unsent", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-one-mailbox-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    database.upsertLead(lead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"));
    database.upsertLead(lead("mi-1", "bea@example.com", MI_PAGE_ID, "Mi Dental Care"));
    const sent: OutboundMail[] = [];
    const result = await sendPendingWelcomeEmails(database, capture(sent), null, {
      pauseMs: 0,
      accountFor: (clinic) =>
        clinic === "suncity"
          ? { ...account, senderName: "Sun City Dental Care", emailAddress: "booking@suncitydentalcare.ca", smtpUser: "booking@suncitydentalcare.ca" }
          : null,
    });
    assert.equal(result.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.to, "ada@example.com");
    assert.equal(welcomeStatus(database, "sun-1")?.status, "sent");
    assert.equal(welcomeStatus(database, "mi-1"), undefined);
    assert.deepEqual(database.listPendingWelcomeLeads().map((row) => row.id), ["mi-1"]);
    assert.match(result.error ?? "", /Mi Dental Care/);
    database.close();
  });

  it("does not use another mailbox while the clinic passwords are blank", async () => {
    const names = [
      "SUNCITY_SMTP_HOST",
      "SUNCITY_SMTP_USER",
      "SUNCITY_SMTP_PASSWORD",
      "SUNCITY_SMTP_PASS",
      "SUNCITY_SMTP_FROM",
      "MI_SMTP_HOST",
      "MI_SMTP_USER",
      "MI_SMTP_PASSWORD",
      "MI_SMTP_PASS",
      "MI_SMTP_FROM",
    ];
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    const calls: string[] = [];
    const database: WelcomeDatabase = {
      listPendingWelcomeLeads: () => [
        welcomeLead("sun-1", "ada@example.com", SUNCITY_PAGE_ID, "Suncity Dental Care"),
        welcomeLead("mi-1", "bea@example.com", MI_PAGE_ID, "Mi Dental Care"),
      ],
      claimWelcomeLead: () => {
        calls.push("claim");
        return true;
      },
      saveWelcomeResult: () => {
        calls.push("save");
      },
      loadEmailAccount: () => {
        calls.push("load");
        return account;
      },
    };
    try {
      for (const name of names) delete process.env[name];
      process.env.SUNCITY_SMTP_HOST = "smtp.hostinger.com";
      process.env.SUNCITY_SMTP_USER = "booking@suncitydentalcare.ca";
      process.env.SUNCITY_SMTP_FROM = "booking@suncitydentalcare.ca";
      process.env.MI_SMTP_HOST = "smtp.hostinger.com";
      process.env.MI_SMTP_USER = "booking@midentalcare.ca";
      process.env.MI_SMTP_FROM = "booking@midentalcare.ca";
      const result = await deliverPendingWelcomeEmails(database);
      assert.equal(result.sent, 0);
      assert.equal(result.unresolved, 2);
      assert.match(result.error ?? "", /No SMTP mailbox/);
      assert.deepEqual(calls, []);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("rejects addresses that cannot receive mail and accepts a normal address", () => {
    assert.equal(isEmail("ada@example.com"), true);
    assert.equal(isEmail("ada@example.com "), false);
    for (const value of ["", "ada", "ada@", "@example.com", "ada@example", "ada example@example.com", "ada@@example.com"]) {
      assert.equal(isEmail(value), false, value);
    }
  });
});

describe("sync stays independent of welcome email", () => {
  it("saves a synced lead and does not write a welcome row", async () => {
    const directory = mkdtempSync(join(tmpdir(), "welcome-sync-"));
    const database = LeadDatabase.open(join(directory, "leads.db"));
    const result = await runSync(settings(join(directory, "leads.db")), database, new OneLeadSource(), undefined);
    assert.equal(result.status, "ok");
    assert.equal(result.leads_saved, 1);
    assert.equal(database.getLead("sync-1")?.email, "sync@example.com");
    assert.equal(database.getLead("sync-1")?.phone_number, "+14165550100");
    assert.equal(database.getLead("sync-1")?.page_name, "Suncity Dental Care");
    assert.equal(database.countLeads(), 1);
    assert.equal(database.listPendingWelcomeLeads().length, 1);
    assert.equal(welcomeCount(database), 0);
    database.close();
  });
});

function welcomeLead(id: string, email: string, pageId: string, pageName: string) {
  return { id, email, fullName: "Ada Lovelace", pageId, pageName };
}

function capture(sent: OutboundMail[]): MailSender {
  return { async send(message) { sent.push(message); } };
}

function welcomeStatus(database: LeadDatabase, id: string) {
  return (database as unknown as { db: { prepare(sql: string): { get(...args: unknown[]): unknown } } }).db
    .prepare("SELECT status, clinic, attempts, error, email FROM welcome_emails WHERE lead_id = ?")
    .get(id) as { status: string; clinic: string; attempts: number; error: string | null; email: string } | undefined;
}

function welcomeCount(database: LeadDatabase) {
  return (database as unknown as { db: { prepare(sql: string): { get(): { count: number } } } }).db
    .prepare("SELECT COUNT(*) AS count FROM welcome_emails")
    .get().count;
}

function settings(databasePath: string) {
  return new Settings({
    accessToken: "test-token",
    pageIds: [SUNCITY_PAGE_ID],
    formIds: [],
    campaignFilters: [],
    formFilters: [],
    graphVersion: "v25.0",
    databasePath,
    intervalMinutes: 0,
    lookbackDays: 90,
    overlapMinutes: 0,
    host: "127.0.0.1",
    port: 8080,
    syncOnStart: false,
    apiKey: "",
  });
}

class OneLeadSource {
  async listForms() {
    return [{ id: "form-1", name: "Nov Dentures 2026", page_id: SUNCITY_PAGE_ID, page_name: "Suncity Dental Care" }];
  }
  async *iterLeads() {
    yield {
      id: "sync-1",
      created_time: "2026-11-13T14:17:21+0000",
      form_id: "form-1",
      campaign_name: "Nov Dentures",
      field_data: [
        { name: "full_name", values: ["Sync Person"] },
        { name: "email", values: ["sync@example.com"] },
        { name: "phone_number", values: ["+14165550100"] },
      ],
    };
  }
}
