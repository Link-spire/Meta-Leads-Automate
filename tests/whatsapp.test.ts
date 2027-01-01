import assert from "node:assert/strict";
import { createHmac } from "crypto";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it } from "node:test";
import { LeadDatabase } from "../src/db";
import { leadFromApi } from "../src/normalize";
import {
  apiKeyFromAuthorization,
  parseCustomWhatsAppRequest,
  parsePhoneList,
  sendCustomWhatsApp,
  sendPendingWelcomeWhatsApp,
  toWhatsAppNumber,
  validWebhookSignature,
  verifyWebhookChallenge,
  webhookStatuses,
  whatsappApiKeyMatches,
  WhatsAppSender,
} from "../src/whatsapp";
import { clinicForLead, MI_PAGE_ID, SUNCITY_PAGE_ID, whatsappWelcomeText } from "../src/welcome-template";

function lead(id: string, phone: string, pageId: string, pageName: string) {
  const row = leadFromApi(
    {
      id,
      created_time: "2026-11-13T14:17:21+0000",
      field_data: [
        { name: "full_name", values: ["Ada Lovelace"] },
        { name: "phone_number", values: [phone] },
        { name: "email", values: [`${id}@example.com`] },
      ],
    },
    "Nov Dentures 2026",
  );
  row.pageId = pageId;
  row.pageName = pageName;
  return row;
}

function withWhatsApp(run: () => Promise<void> | void) {
  const names = [
    "WHATSAPP_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "SUNCITY_WHATSAPP_TOKEN",
    "SUNCITY_WHATSAPP_PHONE_NUMBER_ID",
    "SUNCITY_WHATSAPP_TEMPLATE",
    "MI_WHATSAPP_TOKEN",
    "MI_WHATSAPP_PHONE_NUMBER_ID",
    "MI_WHATSAPP_TEMPLATE",
    "WHATSAPP_DEFAULT_REGION",
  ];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  delete process.env.WHATSAPP_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.SUNCITY_WHATSAPP_TOKEN = "shared-token";
  process.env.SUNCITY_WHATSAPP_PHONE_NUMBER_ID = "111";
  process.env.SUNCITY_WHATSAPP_TEMPLATE = "suncity_facebook_lead_welcome";
  delete process.env.MI_WHATSAPP_TOKEN;
  delete process.env.MI_WHATSAPP_PHONE_NUMBER_ID;
  process.env.MI_WHATSAPP_TEMPLATE = "mi_facebook_lead_welcome";
  process.env.WHATSAPP_DEFAULT_REGION = "CA";
  return Promise.resolve()
    .then(run)
    .finally(() => {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
}

describe("whatsapp welcome", () => {
  it("keeps each clinic message on its own address and phone line", () => {
    const suncity = whatsappWelcomeText(clinicForLead(SUNCITY_PAGE_ID, "Suncity Dental Care")!);
    const mi = whatsappWelcomeText(clinicForLead(MI_PAGE_ID, "Mi Dental Care")!);
    assert.match(suncity, /Welcome to Suncity Dental Care/);
    assert.match(suncity, /2761 Markham Road/);
    assert.match(suncity, /www\.suncitydentalcare\.ca|https:\/\/www\.suncitydentalcare\.ca/);
    assert.doesNotMatch(suncity, /Finch Avenue/);
    assert.doesNotMatch(suncity, /midentalcare\.ca/);
    assert.match(mi, /Welcome to Mi Dental Care/);
    assert.match(mi, /200 Finch Avenue West/);
    assert.match(mi, /https:\/\/www\.midentalcare\.ca/);
    assert.doesNotMatch(mi, /Markham Road/);
    assert.doesNotMatch(mi, /suncitydentalcare\.ca/);
    assert.ok(suncity.length <= 1024);
    assert.ok(mi.length <= 1024);
  });

  it("normalizes Canadian lead numbers and rejects an unusable value", () => {
    assert.equal(toWhatsAppNumber("(416) 555-0100"), "14165550100");
    assert.equal(toWhatsAppNumber("+1 416 555 0100"), "14165550100");
    assert.equal(toWhatsAppNumber("4165550100"), "14165550100");
    assert.equal(toWhatsAppNumber("not a phone"), null);
    assert.equal(toWhatsAppNumber("+923425552020"), "923425552020");
    assert.deepEqual(parsePhoneList("4165550100, 4165550101\n4165550102"), ["4165550100", "4165550101", "4165550102"]);
  });

  it("sends each clinic template from the shared WhatsApp number and does not send the same phone twice", async () => {
    await withWhatsApp(async () => {
      const directory = mkdtempSync(join(tmpdir(), "whatsapp-"));
      const database = LeadDatabase.open(join(directory, "leads.db"));
      database.upsertLead(lead("sun-1", "4165550100", SUNCITY_PAGE_ID, "Suncity Dental Care"));
      database.upsertLead(lead("sun-2", "+1 416 555 0100", SUNCITY_PAGE_ID, "Suncity Dental Care"));
      database.upsertLead(lead("mi-1", "4165550100", MI_PAGE_ID, "Mi Dental Care"));
      database.upsertLead(lead("bad", "123", MI_PAGE_ID, "Mi Dental Care"));
      const sent: Array<{ clinic: string; template: string; phoneNumberId: string; token: string; to: string }> = [];
      const sender: WhatsAppSender = {
        async sendTemplate(account, to) {
          sent.push({
            clinic: account.clinic,
            template: account.template,
            phoneNumberId: account.phoneNumberId,
            token: account.token,
            to,
          });
          return `wamid.${account.clinic}.${to}`;
        },
        async sendText() {
          throw new Error("welcome must use a template");
        },
      };
      const first = await sendPendingWelcomeWhatsApp(database, sender, database.listPendingWelcomeWhatsApp(), 0);
      assert.equal(first.sent, 2);
      assert.equal(first.skipped, 1);
      assert.deepEqual(
        sent.map((item) => `${item.clinic}|${item.template}|${item.phoneNumberId}|${item.token}|${item.to}`).sort(),
        [
          "mi|mi_facebook_lead_welcome|111|shared-token|14165550100",
          "suncity|suncity_facebook_lead_welcome|111|shared-token|14165550100",
        ],
      );
      const second = await sendPendingWelcomeWhatsApp(database, sender, database.listPendingWelcomeWhatsApp(), 0);
      assert.equal(second.sent, 0);
      assert.equal(sent.length, 2);
      database.close();
    });
  });

  it("sends the Mi Dental template from the shared number when only the Suncity credentials are set", async () => {
    await withWhatsApp(async () => {
      const directory = mkdtempSync(join(tmpdir(), "whatsapp-shared-"));
      const database = LeadDatabase.open(join(directory, "leads.db"));
      database.upsertLead(lead("mi-1", "4165550101", MI_PAGE_ID, "Mi Dental Care"));
      const sent: string[] = [];
      const sender: WhatsAppSender = {
        async sendTemplate(account, to) {
          sent.push(`${account.clinic}|${account.template}|${account.phoneNumberId}|${to}`);
          return "wamid.ok";
        },
        async sendText() {
          return "wamid.text";
        },
      };
      const result = await sendPendingWelcomeWhatsApp(database, sender, database.listPendingWelcomeWhatsApp(), 0);
      assert.equal(result.sent, 1);
      assert.deepEqual(sent, ["mi|mi_facebook_lead_welcome|111|14165550101"]);
      database.close();
    });
  });

  it("leaves both clinics unsent when the shared WhatsApp account is missing", async () => {
    await withWhatsApp(async () => {
      delete process.env.SUNCITY_WHATSAPP_TOKEN;
      delete process.env.SUNCITY_WHATSAPP_PHONE_NUMBER_ID;
      const directory = mkdtempSync(join(tmpdir(), "whatsapp-missing-"));
      const database = LeadDatabase.open(join(directory, "leads.db"));
      database.upsertLead(lead("sun-1", "4165550100", SUNCITY_PAGE_ID, "Suncity Dental Care"));
      database.upsertLead(lead("mi-1", "4165550101", MI_PAGE_ID, "Mi Dental Care"));
      const sent: string[] = [];
      const sender: WhatsAppSender = {
        async sendTemplate(account, to) {
          sent.push(`${account.clinic}:${to}`);
          return "wamid.ok";
        },
        async sendText() {
          return "wamid.text";
        },
      };
      const result = await sendPendingWelcomeWhatsApp(database, sender, database.listPendingWelcomeWhatsApp(), 0);
      assert.equal(result.sent, 0);
      assert.deepEqual(sent, []);
      assert.deepEqual(
        database.listPendingWelcomeWhatsApp().map((row) => row.id).sort(),
        ["mi-1", "sun-1"],
      );
      database.close();
    });
  });

  it("sends a custom message to each valid number and skips a bad one", async () => {
    await withWhatsApp(async () => {
      const sent: string[] = [];
      const sender: WhatsAppSender = {
        async sendTemplate() {
          throw new Error("custom text should not use the welcome template");
        },
        async sendText(account, to, body) {
          sent.push(`${to}|${body}`);
          assert.equal(account.clinic, undefined);
          assert.equal(account.phoneNumberId, "111");
          return "wamid.custom";
        },
      };
      const result = await sendCustomWhatsApp({
        phones: ["4165550199", "nope", "4165550188"],
        text: "Your appointment is confirmed.",
        sender,
        pauseMs: 0,
      });
      assert.equal(result.sent, 2);
      assert.equal(result.skipped, 1);
      assert.deepEqual(sent, ["14165550199|Your appointment is confirmed.", "14165550188|Your appointment is confirmed."]);
    });
  });

  it("does not mark a lead sent when WhatsApp rejects the template", async () => {
    await withWhatsApp(async () => {
      const directory = mkdtempSync(join(tmpdir(), "whatsapp-fail-"));
      const database = LeadDatabase.open(join(directory, "leads.db"));
      database.upsertLead(lead("sun-1", "4165550100", SUNCITY_PAGE_ID, "Suncity Dental Care"));
      const sender: WhatsAppSender = {
        async sendTemplate() {
          throw new Error("template name does not exist shared-token");
        },
        async sendText() {
          throw new Error("welcome must use a template");
        },
      };
      const result = await sendPendingWelcomeWhatsApp(database, sender, database.listPendingWelcomeWhatsApp(), 0);
      assert.equal(result.sent, 0);
      assert.equal(result.failed, 1);
      const row = database["db"].prepare("SELECT status, error FROM welcome_whatsapp WHERE lead_id = ?").get("sun-1") as {
        status: string;
        error: string;
      };
      assert.equal(row.status, "failed");
      assert.match(row.error, /template name does not exist \[hidden\]/);
      assert.doesNotMatch(row.error, /shared-token/);
      database.close();
    });
  });

  it("refuses a Suncity send when the template name belongs to Mi Dental", async () => {
    await withWhatsApp(async () => {
      process.env.SUNCITY_WHATSAPP_TEMPLATE = "mi_facebook_lead_welcome";
      const directory = mkdtempSync(join(tmpdir(), "whatsapp-template-"));
      const database = LeadDatabase.open(join(directory, "leads.db"));
      database.upsertLead(lead("sun-1", "4165550100", SUNCITY_PAGE_ID, "Suncity Dental Care"));
      const sent: string[] = [];
      const sender: WhatsAppSender = {
        async sendTemplate(account) {
          sent.push(account.template);
          return "wamid.bad";
        },
        async sendText() {
          throw new Error("welcome must use a template");
        },
      };
      const result = await sendPendingWelcomeWhatsApp(database, sender, database.listPendingWelcomeWhatsApp(), 0);
      assert.equal(result.sent, 0);
      assert.equal(sent.length, 0);
      assert.match(result.error ?? "", /template belongs to the other clinic/);
      assert.deepEqual(database.listPendingWelcomeWhatsApp().map((row) => row.id), ["sun-1"]);
      database.close();
    });
  });

  it("sends each clinic template from the shared WhatsApp number", async () => {
    await withWhatsApp(async () => {
      const sent: string[] = [];
      const sender: WhatsAppSender = {
        async sendTemplate(account, to) {
          sent.push(`${account.clinic}|${account.template}|${account.phoneNumberId}|${to}`);
          return "wamid.shared";
        },
        async sendText() {
          throw new Error("test send must use the welcome template");
        },
      };
      const suncity = await sendCustomWhatsApp({
        clinic: "suncity",
        phones: ["+923425552020"],
        sender,
        pauseMs: 0,
      });
      const mi = await sendCustomWhatsApp({
        clinic: "mi",
        phones: ["+923425552020"],
        sender,
        pauseMs: 0,
      });
      assert.equal(suncity.sent, 1);
      assert.equal(mi.sent, 1);
      assert.deepEqual(sent, [
        "suncity|suncity_facebook_lead_welcome|111|923425552020",
        "mi|mi_facebook_lead_welcome|111|923425552020",
      ]);
    });
  });

  it("accepts the frontend authorization key and a custom message for several numbers", () => {
    assert.equal(apiKeyFromAuthorization("Bearer clinic-send-key"), "clinic-send-key");
    assert.equal(apiKeyFromAuthorization("clinic-send-key"), "clinic-send-key");
    assert.equal(whatsappApiKeyMatches("clinic-send-key", "clinic-send-key"), true);
    assert.equal(whatsappApiKeyMatches("wrong-key", "clinic-send-key"), false);
    assert.equal(whatsappApiKeyMatches("", "clinic-send-key"), false);
    assert.deepEqual(parseCustomWhatsAppRequest({ numbers: ["+923425552020", "4165550100"], message: " Clinic is open today. " }), {
      numbers: ["+923425552020", "4165550100"],
      message: "Clinic is open today.",
    });
    assert.deepEqual(parseCustomWhatsAppRequest({ phones: ["4165550100"], message: "Hello" }), {
      numbers: ["4165550100"],
      message: "Hello",
    });
    assert.deepEqual(parseCustomWhatsAppRequest({ message: "Hello" }), { error: "Send numbers as an array." });
    assert.deepEqual(parseCustomWhatsAppRequest({ numbers: [], message: "Hello" }), { error: "Add at least one phone number." });
    assert.deepEqual(parseCustomWhatsAppRequest({ numbers: ["4165550100"], message: "  " }), { error: "Add a custom message." });
  });

  it("accepts the Meta verify token and rejects a bad webhook signature", () => {
    assert.equal(
      verifyWebhookChallenge({ "hub.mode": "subscribe", "hub.verify_token": "clinic-verify", "hub.challenge": "1158201444" }, "clinic-verify"),
      "1158201444",
    );
    assert.equal(verifyWebhookChallenge({ "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "1" }, "clinic-verify"), null);
    const body = Buffer.from('{"object":"whatsapp_business_account"}');
    const signature = `sha256=${createHmac("sha256", "app-secret").update(body).digest("hex")}`;
    assert.equal(validWebhookSignature(body, signature, "app-secret"), true);
    assert.equal(validWebhookSignature(body, signature, "other-secret"), false);
    const statuses = webhookStatuses({
      entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status: "delivered" }] } }] }],
    });
    assert.deepEqual(statuses, [{ wamid: "wamid.1", status: "delivered", error: null }]);
  });
});
