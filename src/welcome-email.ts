import nodemailer from "nodemailer";
import { clinicForLead, ClinicTemplate, renderWelcome, WelcomeContent } from "./welcome-template";

export interface WelcomeLead {
  id: string;
  email: string;
  fullName: string | null;
  pageId: string | null;
  pageName: string | null;
}

export interface EmailAccount {
  senderName: string;
  emailAddress: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
}

export interface WelcomeWrite {
  leadId: string;
  email: string;
  clinic: string;
  status: "sent" | "failed" | "skipped";
  error: string | null;
}

export interface WelcomeDatabase {
  listPendingWelcomeLeads(): Promise<WelcomeLead[]> | WelcomeLead[];
  claimWelcomeLead(lead: WelcomeLead, clinic: string): Promise<boolean> | boolean;
  saveWelcomeResult(input: WelcomeWrite): Promise<void> | void;
  loadEmailAccount(): Promise<EmailAccount | null> | EmailAccount | null;
}

export interface OutboundMail {
  from: string;
  to: string;
  replyTo: string;
  subject: string;
  html: string;
  text: string;
  attachments: Array<{ filename: string; path: string; cid: string }>;
}

export interface MailSender {
  send(message: OutboundMail): Promise<void>;
}

export interface WelcomeRunResult {
  pending: number;
  sent: number;
  already: number;
  skipped: number;
  failed: number;
  unresolved: number;
  error: string | null;
}

const EMPTY_RESULT: WelcomeRunResult = {
  pending: 0,
  sent: 0,
  already: 0,
  skipped: 0,
  failed: 0,
  unresolved: 0,
  error: null,
};

export function emailAccountFromEnv(): EmailAccount | null {
  const host = text(process.env.SMTP_HOST);
  const user = text(process.env.SMTP_USER);
  const pass = text(process.env.SMTP_PASSWORD) || text(process.env.SMTP_PASS);
  const from = text(process.env.SMTP_FROM) || user;
  if (!host || !user || !pass || !from) return null;
  const port = Number.parseInt(text(process.env.SMTP_PORT) || "465", 10);
  return {
    senderName: text(process.env.SMTP_FROM_NAME) || from,
    emailAddress: from,
    smtpHost: host,
    smtpPort: Number.isFinite(port) && port > 0 ? port : 465,
    smtpUser: user,
    smtpPass: pass,
  };
}

export function welcomeFromAddress(): string {
  return text(process.env.SMTP_FROM);
}

const CLINIC_SMTP = {
  suncity: { prefix: "SUNCITY", senderName: "Sun City Dental Care" },
  mi: { prefix: "MI", senderName: "MI Dental Care" },
} as const;

/** Mailbox for one clinic. The password stays in the environment and is never given a default. */
export function clinicAccountFromEnv(clinic: "suncity" | "mi"): EmailAccount | null {
  const fields = clinicSmtpFields(clinic);
  if (!fields.host || !fields.user || !fields.pass || !fields.from) return null;
  return {
    senderName: fields.senderName,
    emailAddress: fields.from,
    smtpHost: fields.host,
    smtpPort: fields.port,
    smtpUser: fields.user,
    smtpPass: fields.pass,
  };
}

function clinicSmtpFields(clinic: "suncity" | "mi") {
  const spec = CLINIC_SMTP[clinic];
  const host = text(process.env[`${spec.prefix}_SMTP_HOST`]);
  const user = text(process.env[`${spec.prefix}_SMTP_USER`]);
  const pass = text(process.env[`${spec.prefix}_SMTP_PASSWORD`]) || text(process.env[`${spec.prefix}_SMTP_PASS`]);
  const from = text(process.env[`${spec.prefix}_SMTP_FROM`]) || user;
  const port = Number.parseInt(text(process.env[`${spec.prefix}_SMTP_PORT`]) || "465", 10);
  return {
    host,
    user,
    pass,
    from,
    port: Number.isFinite(port) && port > 0 ? port : 465,
    senderName: text(process.env[`${spec.prefix}_SMTP_FROM_NAME`]) || spec.senderName,
  };
}

/** Uses a full SMTP env account when one is set, otherwise the saved mailbox. SMTP_FROM replaces the visible address. */
export function resolveWelcomeAccount(stored: EmailAccount | null): EmailAccount | null {
  const base = emailAccountFromEnv() ?? stored;
  if (!base) return null;
  const from = welcomeFromAddress();
  return from ? { ...base, emailAddress: from } : base;
}

export function dailyJobExitCode(
  syncStatus: string,
  welcomeError: string | null | undefined,
  whatsappError?: string | null,
): number {
  if (syncStatus === "busy") return 0;
  if (syncStatus !== "ok") return 1;
  return welcomeError || whatsappError ? 1 : 0;
}

export function createSmtpMailer(account: EmailAccount): MailSender {
  const transport = nodemailer.createTransport({
    host: account.smtpHost,
    port: account.smtpPort,
    secure: account.smtpPort === 465,
    auth: { user: account.smtpUser, pass: account.smtpPass },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 30_000,
  });
  return {
    async send(message) {
      await withTimeout(
        transport.sendMail({
          from: message.from,
          to: message.to,
          replyTo: message.replyTo,
          subject: message.subject,
          html: message.html,
          text: message.text,
          attachments: message.attachments,
        }),
        30_000,
        "Welcome email timed out",
      );
    },
  };
}

export async function deliverWelcomeEmailsUntilSettled(database: WelcomeDatabase, passes = 3): Promise<WelcomeRunResult> {
  let result = await deliverPendingWelcomeEmails(database);
  for (let pass = 1; pass < passes && result.failed > 0; pass += 1) {
    await delay(1000);
    result = await deliverPendingWelcomeEmails(database);
  }
  return result;
}

export async function deliverPendingWelcomeEmails(database: WelcomeDatabase): Promise<WelcomeRunResult> {
  const pending = await database.listPendingWelcomeLeads();
  const suncity = clinicAccountFromEnv("suncity");
  const mi = clinicAccountFromEnv("mi");
  return sendPendingWelcomeEmails(database, null, null, {
    pending,
    accountFor: (clinic) => (clinic === "suncity" ? suncity : mi),
  });
}

export async function sendPendingWelcomeEmails(
  database: WelcomeDatabase,
  mailer: MailSender | null,
  account: EmailAccount | null,
  options: {
    pending?: WelcomeLead[];
    pauseMs?: number;
    accountFor?: (clinic: "suncity" | "mi") => EmailAccount | null;
  } = {},
): Promise<WelcomeRunResult> {
  const pauseMs = options.pauseMs ?? 200;
  const pending = options.pending ?? (await database.listPendingWelcomeLeads());
  const result: WelcomeRunResult = { ...EMPTY_RESULT, pending: pending.length };
  const groups = new Map<string, { clinic: ClinicTemplate; email: string; leads: WelcomeLead[] }>();
  for (const lead of pending) {
    const email = lead.email.trim();
    if (!isEmail(email)) {
      await database.saveWelcomeResult({
        leadId: lead.id,
        email,
        clinic: "unknown",
        status: "skipped",
        error: "Invalid email address",
      });
      result.skipped += 1;
      continue;
    }
    const clinic = clinicForLead(lead.pageId, lead.pageName);
    if (!clinic) {
      result.unresolved += 1;
      console.warn(`Welcome email skipped for lead ${lead.id}: page ${lead.pageName ?? lead.pageId ?? "unknown"} has no template`);
      continue;
    }
    const key = `${clinic.key}\n${email.toLowerCase()}`;
    const group = groups.get(key);
    if (group) group.leads.push(lead);
    else groups.set(key, { clinic, email, leads: [lead] });
  }

  let sentCount = 0;
  for (const group of groups.values()) {
    const clinicAccount = options.accountFor?.(group.clinic.key) ?? account;
    if (!clinicAccount) {
      result.unresolved += group.leads.length;
      result.error = `No SMTP mailbox for ${group.clinic.name}. Set its SMTP user, host, and password.`;
      continue;
    }
    const content = renderWelcome(group.clinic);
    const fromAddress = clinicAccount.emailAddress || clinicAccount.smtpUser;
    const mismatch = clinicSendMismatch(group.clinic, content, fromAddress, clinicAccount.smtpUser);
    if (mismatch) {
      result.unresolved += group.leads.length;
      result.error = mismatch;
      console.warn(mismatch);
      continue;
    }
    const claimed: WelcomeLead[] = [];
    for (const lead of group.leads) {
      if (await database.claimWelcomeLead(lead, group.clinic.key)) claimed.push(lead);
    }
    result.already += group.leads.length - claimed.length;
    if (!claimed.length) continue;
    const sender = mailer ?? createSmtpMailer(clinicAccount);
    const message = {
      from: formatFrom(clinicAccount.senderName || group.clinic.name, fromAddress),
      to: group.email,
      replyTo: formatFrom(clinicAccount.senderName || group.clinic.name, fromAddress),
      subject: content.subject,
      html: content.html,
      text: content.text,
      attachments: content.attachments,
    };
    try {
      await sendMailWithRetry(sender, message);
    } catch (error) {
      const reason = publicError(error, clinicAccount.smtpPass);
      for (const lead of claimed) {
        await database.saveWelcomeResult({
          leadId: lead.id,
          email: group.email,
          clinic: group.clinic.key,
          status: "failed",
          error: reason,
        });
      }
      result.failed += 1;
      console.warn(`Welcome email failed for ${maskEmail(group.email)}: ${reason}`);
      continue;
    }
    try {
      for (const lead of claimed) {
        await database.saveWelcomeResult({
          leadId: lead.id,
          email: group.email,
          clinic: group.clinic.key,
          status: "sent",
          error: null,
        });
      }
    } catch (error) {
      const reason = publicError(error, clinicAccount.smtpPass);
      result.error = `Welcome email was accepted for ${maskEmail(group.email)} but was not recorded: ${reason}`;
      console.warn(result.error);
      continue;
    }
    result.sent += 1;
    sentCount += 1;
    console.log(
      `Welcome email sent (${group.clinic.name}) to ${maskEmail(group.email)} for ${claimed.length} lead${claimed.length === 1 ? "" : "s"}`,
    );
    if (pauseMs > 0 && sentCount < groups.size) await delay(pauseMs);
  }
  if (result.failed && !result.error) {
    result.error = `Welcome email failed for ${result.failed} address${result.failed === 1 ? "" : "es"}.`;
  }
  return result;
}

async function sendMailWithRetry(sender: MailSender, message: OutboundMail): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await sender.send(message);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await delay(500 * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const CLINIC_MARKERS = {
  suncity: { street: "Markham Road", site: "suncitydentalcare.ca", logo: "suncity-logo.png" },
  mi: { street: "Finch Avenue", site: "midentalcare.ca", logo: "mi-logo.png" },
} as const;

/** Stops a Suncity message from using the Mi Dental template or mailbox, and the reverse. */
export function clinicSendMismatch(
  clinic: ClinicTemplate,
  content: WelcomeContent,
  fromAddress: string,
  smtpUser: string,
): string | null {
  const own = CLINIC_MARKERS[clinic.key];
  const other = CLINIC_MARKERS[clinic.key === "suncity" ? "mi" : "suncity"];
  const body = `${content.subject}\n${content.html}\n${content.text}`;
  const logos = content.attachments.map((item) => `${item.filename} ${item.path}`).join(" ");
  const templateMatches =
    content.subject === clinic.subject &&
    body.includes(own.street) &&
    body.includes(own.site) &&
    !body.includes(other.street) &&
    !body.includes(other.site) &&
    logos.includes(own.logo) &&
    !logos.includes(other.logo);
  if (!templateMatches) return `Refusing the ${clinic.name} email because the template belongs to the other clinic.`;
  const identity = `${fromAddress} ${smtpUser}`.toLowerCase();
  const usesClinicMailbox = identity.includes(own.site) || identity.includes(other.site);
  const ownMailbox = fromAddress.toLowerCase().endsWith(`@${own.site}`) && smtpUser.toLowerCase().endsWith(`@${own.site}`);
  if (usesClinicMailbox && !ownMailbox) {
    return `Refusing the ${clinic.name} email because the mailbox belongs to the other clinic.`;
  }
  return null;
}

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function formatFrom(name: string, address: string): string {
  return `"${name.replace(/"/g, "")}" <${address}>`;
}

function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

function publicError(error: unknown, secret: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const hidden = secret ? message.split(secret).join("[hidden]") : message;
  return hidden.slice(0, 500);
}

function text(value: string | undefined): string {
  return (value ?? "").trim();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
