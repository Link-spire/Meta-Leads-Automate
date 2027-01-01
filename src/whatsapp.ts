import { createHmac, timingSafeEqual } from "crypto";
import { CountryCode, parsePhoneNumberFromString } from "libphonenumber-js";
import { clinicForLead, ClinicTemplate, whatsappWelcomeText } from "./welcome-template";

export interface WhatsAppLead {
  id: string;
  phone: string;
  fullName: string | null;
  pageId: string | null;
  pageName: string | null;
}

export interface WhatsAppAccount {
  clinic?: "suncity" | "mi";
  token: string;
  phoneNumberId: string;
  template: string;
  language: string;
}

export interface WhatsAppWrite {
  leadId: string;
  phone: string;
  clinic: string;
  status: "sent" | "failed" | "skipped";
  error: string | null;
  wamid: string | null;
}

export interface WhatsAppDatabase {
  listPendingWelcomeWhatsApp(): Promise<WhatsAppLead[]> | WhatsAppLead[];
  claimWelcomeWhatsApp(lead: WhatsAppLead, clinic: string): Promise<boolean> | boolean;
  saveWelcomeWhatsApp(input: WhatsAppWrite): Promise<void> | void;
  updateWhatsAppDelivery(wamid: string, status: string, error: string | null): Promise<void> | void;
}

export interface WhatsAppSender {
  sendTemplate(account: WhatsAppAccount, to: string): Promise<string>;
  sendText(account: WhatsAppAccount, to: string, body: string): Promise<string>;
}

export interface WhatsAppRunResult {
  pending: number;
  sent: number;
  already: number;
  skipped: number;
  failed: number;
  unresolved: number;
  error: string | null;
}

const EMPTY: WhatsAppRunResult = {
  pending: 0,
  sent: 0,
  already: 0,
  skipped: 0,
  failed: 0,
  unresolved: 0,
  error: null,
};

const CLINIC_WHATSAPP = {
  suncity: { prefix: "SUNCITY", template: "suncity_facebook_lead_welcome" },
  mi: { prefix: "MI", template: "mi_facebook_lead_welcome" },
} as const;

export function whatsappGraphVersion(): string {
  const raw = text(process.env.WHATSAPP_GRAPH_VERSION) || "v27.0";
  return raw.startsWith("v") ? raw : `v${raw}`;
}

export function whatsappAccountFromEnv(clinic: "suncity" | "mi"): WhatsAppAccount | null {
  const shared = sharedWhatsAppAccount();
  if (!shared) return null;
  const spec = CLINIC_WHATSAPP[clinic];
  return {
    clinic,
    token: shared.token,
    phoneNumberId: shared.phoneNumberId,
    template: text(process.env[`${spec.prefix}_WHATSAPP_TEMPLATE`]) || spec.template,
    language: text(process.env[`${spec.prefix}_WHATSAPP_TEMPLATE_LANG`]) || "en_US",
  };
}

export function whatsappConfigured(): boolean {
  return Boolean(sharedWhatsAppAccount());
}

function sharedSendAccount(): WhatsAppAccount | null {
  const shared = sharedWhatsAppAccount();
  if (!shared) return null;
  return {
    token: shared.token,
    phoneNumberId: shared.phoneNumberId,
    template: "",
    language: "en_US",
  };
}

function sharedWhatsAppAccount(): { token: string; phoneNumberId: string } | null {
  const pairs = [
    [text(process.env.WHATSAPP_TOKEN), text(process.env.WHATSAPP_PHONE_NUMBER_ID)],
    [text(process.env.SUNCITY_WHATSAPP_TOKEN), text(process.env.SUNCITY_WHATSAPP_PHONE_NUMBER_ID)],
    [text(process.env.MI_WHATSAPP_TOKEN), text(process.env.MI_WHATSAPP_PHONE_NUMBER_ID)],
  ];
  for (const [token, phoneNumberId] of pairs) {
    if (token && phoneNumberId) return { token, phoneNumberId };
  }
  return null;
}

/** Digits only, with country code, as the Cloud API expects. Canadian numbers may omit +1. */
export function toWhatsAppNumber(value: string, region = text(process.env.WHATSAPP_DEFAULT_REGION) || "CA"): string | null {
  const parsed = parsePhoneNumberFromString(value.trim(), region as CountryCode);
  if (!parsed?.isValid()) return null;
  return parsed.number.replace(/^\+/, "");
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return `***${digits.slice(-4)}`;
}

export function createWhatsAppSender(): WhatsAppSender {
  return {
    sendTemplate(account, to) {
      return postMessage(account, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "template",
        template: { name: account.template, language: { code: account.language } },
      });
    },
    sendText(account, to, body) {
      return postMessage(account, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "text",
        text: { preview_url: false, body },
      });
    },
  };
}

export async function deliverPendingWelcomeWhatsApp(
  database: WhatsAppDatabase,
  sender: WhatsAppSender = createWhatsAppSender(),
): Promise<WhatsAppRunResult> {
  if (!whatsappConfigured()) {
    return { ...EMPTY, error: "WhatsApp welcome skipped: set the shared WhatsApp token and phone number id." };
  }
  const pending = await database.listPendingWelcomeWhatsApp();
  return sendPendingWelcomeWhatsApp(database, sender, pending);
}

export async function deliverWelcomeWhatsAppUntilSettled(
  database: WhatsAppDatabase,
  sender: WhatsAppSender = createWhatsAppSender(),
  passes = 3,
): Promise<WhatsAppRunResult> {
  let result = await deliverPendingWelcomeWhatsApp(database, sender);
  for (let pass = 1; pass < passes && result.failed > 0; pass += 1) {
    await delay(1000);
    result = await deliverPendingWelcomeWhatsApp(database, sender);
  }
  return result;
}

export async function sendPendingWelcomeWhatsApp(
  database: WhatsAppDatabase,
  sender: WhatsAppSender,
  pending: WhatsAppLead[],
  pauseMs = 200,
): Promise<WhatsAppRunResult> {
  const result: WhatsAppRunResult = { ...EMPTY, pending: pending.length };
  const groups = new Map<string, { clinic: ClinicTemplate; phone: string; leads: WhatsAppLead[] }>();

  for (const lead of pending) {
    const phone = toWhatsAppNumber(lead.phone);
    if (!phone) {
      await database.saveWelcomeWhatsApp({
        leadId: lead.id,
        phone: lead.phone.trim(),
        clinic: "unknown",
        status: "skipped",
        error: "Invalid phone number",
        wamid: null,
      });
      result.skipped += 1;
      continue;
    }
    const clinic = clinicForLead(lead.pageId, lead.pageName);
    if (!clinic) {
      result.unresolved += 1;
      console.warn(`WhatsApp welcome skipped for lead ${lead.id}: page ${lead.pageName ?? lead.pageId ?? "unknown"} has no template`);
      continue;
    }
    const key = `${clinic.key}\n${phone}`;
    const group = groups.get(key);
    if (group) group.leads.push(lead);
    else groups.set(key, { clinic, phone, leads: [lead] });
  }

  let sentCount = 0;
  for (const group of groups.values()) {
    const account = whatsappAccountFromEnv(group.clinic.key);
    if (!account) {
      result.unresolved += group.leads.length;
      result.error = "No WhatsApp account is set. Add the shared token and phone number id.";
      continue;
    }
    const otherClinic = group.clinic.key === "suncity" ? "mi" : "suncity";
    if (account.template.toLowerCase().includes(otherClinic === "mi" ? "mi_" : "suncity")) {
      result.unresolved += group.leads.length;
      result.error = `Refusing the ${group.clinic.name} WhatsApp message because the template belongs to the other clinic.`;
      console.warn(result.error);
      continue;
    }
    const body = whatsappWelcomeText(group.clinic);
    if (!body.includes(group.clinic.key === "suncity" ? "Markham Road" : "Finch Avenue")) {
      result.unresolved += group.leads.length;
      result.error = `Refusing the ${group.clinic.name} WhatsApp message because the template belongs to the other clinic.`;
      continue;
    }
    const claimed: WhatsAppLead[] = [];
    for (const lead of group.leads) {
      if (await database.claimWelcomeWhatsApp({ ...lead, phone: group.phone }, group.clinic.key)) claimed.push(lead);
    }
    result.already += group.leads.length - claimed.length;
    if (!claimed.length) continue;

    let wamid: string;
    try {
      wamid = await sendTemplateWithRetry(sender, account, group.phone);
    } catch (error) {
      const reason = publicError(error, account.token);
      for (const lead of claimed) {
        await database.saveWelcomeWhatsApp({
          leadId: lead.id,
          phone: group.phone,
          clinic: group.clinic.key,
          status: "failed",
          error: reason,
          wamid: null,
        });
      }
      result.failed += 1;
      console.warn(`WhatsApp welcome failed for ${maskPhone(group.phone)}: ${reason}`);
      continue;
    }

    try {
      for (const lead of claimed) {
        await database.saveWelcomeWhatsApp({
          leadId: lead.id,
          phone: group.phone,
          clinic: group.clinic.key,
          status: "sent",
          error: null,
          wamid,
        });
      }
    } catch (error) {
      const reason = publicError(error, account.token);
      result.error = `WhatsApp message was accepted for ${maskPhone(group.phone)} but was not recorded: ${reason}`;
      console.warn(result.error);
      continue;
    }

    result.sent += 1;
    sentCount += 1;
    console.log(`WhatsApp welcome sent (${group.clinic.name}) to ${maskPhone(group.phone)} for ${claimed.length} lead${claimed.length === 1 ? "" : "s"}`);
    if (pauseMs > 0 && sentCount < groups.size) await delay(pauseMs);
  }

  if (result.failed && !result.error) {
    result.error = `WhatsApp welcome failed for ${result.failed} number${result.failed === 1 ? "" : "s"}.`;
  }
  return result;
}

async function sendTemplateWithRetry(sender: WhatsAppSender, account: WhatsAppAccount, to: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await sender.sendTemplate(account, to);
    } catch (error) {
      lastError = error;
      if (attempt < 3) await delay(500 * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function sendCustomWhatsApp(options: {
  clinic?: "suncity" | "mi";
  phones: string[];
  text?: string;
  template?: string;
  language?: string;
  sender?: WhatsAppSender;
  pauseMs?: number;
}): Promise<{ sent: number; failed: number; skipped: number; results: Array<{ phone: string; ok: boolean; detail: string }> }> {
  const account = options.clinic ? whatsappAccountFromEnv(options.clinic) : sharedSendAccount();
  if (!account) throw new Error("No WhatsApp account is set. Add the shared token and phone number id.");
  const sender = options.sender ?? createWhatsAppSender();
  const pauseMs = options.pauseMs ?? 200;
  const sendAccount = options.template
    ? { ...account, template: options.template, language: options.language || account.language }
    : account;
  const results: Array<{ phone: string; ok: boolean; detail: string }> = [];
  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const raw of options.phones) {
    const phone = toWhatsAppNumber(raw);
    if (!phone) {
      skipped += 1;
      results.push({ phone: maskPhone(raw), ok: false, detail: "Invalid phone number" });
      continue;
    }
    try {
      const wamid = options.text
        ? await sender.sendText(sendAccount, phone, options.text)
        : await sender.sendTemplate(sendAccount, phone);
      sent += 1;
      results.push({ phone: maskPhone(phone), ok: true, detail: wamid });
      console.log(`WhatsApp message sent to ${maskPhone(phone)}`);
    } catch (error) {
      failed += 1;
      const reason = publicError(error, account.token);
      results.push({ phone: maskPhone(phone), ok: false, detail: reason });
      console.warn(`WhatsApp message failed for ${maskPhone(phone)}: ${reason}`);
    }
    if (pauseMs > 0) await delay(pauseMs);
  }
  return { sent, failed, skipped, results };
}

export function parsePhoneList(value: string): string[] {
  return value
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function apiKeyFromAuthorization(header: string | undefined): string {
  const value = (header ?? "").trim();
  if (value.toLowerCase().startsWith("bearer ")) return value.slice(7).trim();
  return value;
}

export function whatsappApiKeyMatches(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function parseCustomWhatsAppRequest(body: unknown): { numbers: string[]; message: string } | { error: string } {
  const payload = body && typeof body === "object" ? (body as { numbers?: unknown; phones?: unknown; message?: unknown }) : {};
  const rawNumbers = Array.isArray(payload.numbers) ? payload.numbers : Array.isArray(payload.phones) ? payload.phones : null;
  if (!rawNumbers) return { error: "Send numbers as an array." };
  const numbers = rawNumbers.map((item) => String(item ?? "").trim()).filter(Boolean);
  if (!numbers.length) return { error: "Add at least one phone number." };
  if (numbers.length > 100) return { error: "Send at most 100 phone numbers in one request." };
  const message = typeof payload.message === "string" ? payload.message.trim() : "";
  if (!message) return { error: "Add a custom message." };
  if (message.length > 4096) return { error: "The custom message must be 4096 characters or fewer." };
  return { numbers, message };
}

export function verifyWebhookChallenge(query: Record<string, unknown>, verifyToken: string): string | null {
  const mode = String(query["hub.mode"] ?? "");
  const token = String(query["hub.verify_token"] ?? "");
  const challenge = query["hub.challenge"];
  if (mode !== "subscribe" || !verifyToken || token !== verifyToken || challenge === undefined || challenge === null) return null;
  return String(challenge);
}

export function validWebhookSignature(rawBody: Buffer, signature: string | undefined, appSecret: string): boolean {
  if (!appSecret || !signature?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const actual = signature.slice("sha256=".length);
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(actual, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function webhookStatuses(payload: unknown): Array<{ wamid: string; status: string; error: string | null }> {
  const found: Array<{ wamid: string; status: string; error: string | null }> = [];
  const entries = (payload as { entry?: unknown[] })?.entry;
  if (!Array.isArray(entries)) return found;
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown[] })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const statuses = (change as { value?: { statuses?: unknown[] } })?.value?.statuses;
      if (!Array.isArray(statuses)) continue;
      for (const item of statuses) {
        const row = item as { id?: string; status?: string; errors?: Array<{ title?: string; message?: string }> };
        if (!row.id || !row.status) continue;
        const error = row.errors?.[0]?.message || row.errors?.[0]?.title || null;
        found.push({ wamid: row.id, status: row.status, error });
      }
    }
  }
  return found;
}

async function postMessage(account: WhatsAppAccount, body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`https://graph.facebook.com/${whatsappGraphVersion()}/${account.phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${account.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = (await response.json()) as {
    messages?: Array<{ id?: string }>;
    error?: { message?: string; code?: number };
  };
  const wamid = payload.messages?.[0]?.id;
  if (!response.ok || !wamid) {
    const detail = payload.error?.message || `WhatsApp API returned ${response.status}`;
    throw new Error(detail);
  }
  return wamid;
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
