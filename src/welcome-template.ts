import { existsSync } from "fs";
import { join } from "path";
import { ROOT } from "./config";

/** Page that owns the Suncity Dental Care lead forms. */
export const SUNCITY_PAGE_ID = "1050348698156106";
/** Page that owns the Mi Dental Care lead forms. */
export const MI_PAGE_ID = "312802658575239";

const SERVICES = [
  "Dental exams and cleanings",
  "Braces and orthodontics",
  "Dental implants",
  "Cosmetic dentistry",
  "Family dentistry",
  "Canadian Dental Care Plan (CDCP)",
];

export interface ClinicTemplate {
  key: "suncity" | "mi";
  name: string;
  subject: string;
  phone: string;
  phoneHref: string;
  address: string;
  hours: string;
  websiteLabel: string;
  websiteHref: string;
  banner: string;
  heading: string;
  panel: string;
  text: string;
  footer: string;
  accent: string;
  bullet: string;
  logoFile: string;
  logoWidth: number;
}

const SUNCITY: ClinicTemplate = {
  key: "suncity",
  name: "Suncity Dental Care",
  subject: "Welcome to Suncity Dental Care",
  phone: "416-291-4440",
  phoneHref: "tel:+14162914440",
  address: "2761 Markham Road, Unit B9, Scarborough, ON M1X 0A4",
  hours: "Tuesday - Saturday  |  10:30 AM - 5:30 PM",
  websiteLabel: "www.suncitydentalcare.ca",
  websiteHref: "https://www.suncitydentalcare.ca",
  banner: "#f98900",
  heading: "#b65d03",
  panel: "#fff2e6",
  text: "#222222",
  footer: "#212121",
  accent: "#f98900",
  bullet: "#f98900",
  logoFile: "suncity-logo.png",
  logoWidth: 280,
};

const MI: ClinicTemplate = {
  key: "mi",
  name: "Mi Dental Care",
  subject: "Welcome to Mi Dental Care",
  phone: "416-291-4440",
  phoneHref: "tel:+14162914440",
  address: "200 Finch Avenue West, Suite 104, North York, ON M2R 3W4",
  hours: "Tuesday - Saturday  |  10:30 AM - 5:30 PM",
  websiteLabel: "www.midentalcare.ca",
  websiteHref: "https://www.midentalcare.ca",
  banner: "#6038a8",
  heading: "#1b7648",
  panel: "#e9f6ef",
  text: "#2f2448",
  footer: "#2f2448",
  accent: "#76e0a6",
  bullet: "#6038a8",
  logoFile: "mi-logo.png",
  logoWidth: 150,
};

export const WELCOME_SCHEMA = `
CREATE TABLE IF NOT EXISTS welcome_emails (
  lead_id VARCHAR(64) NOT NULL,
  email VARCHAR(320) NOT NULL,
  clinic VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  sent_at DATETIME,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (lead_id)
)`;

export function clinicForLead(pageId: string | null | undefined, pageName: string | null | undefined): ClinicTemplate | null {
  const id = (pageId ?? "").trim();
  if (id === SUNCITY_PAGE_ID) return SUNCITY;
  if (id === MI_PAGE_ID) return MI;
  const name = (pageName ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const suncity = name === "suncity dental care" || name.startsWith("suncity dental care ");
  const mi = name === "mi dental care" || name.startsWith("mi dental care ");
  if (name.includes("suncity") && name.includes("mi dental")) return null;
  if (suncity) return SUNCITY;
  if (mi) return MI;
  return null;
}

/** Same welcome copy as the email, written for an approved WhatsApp template. */
export function whatsappWelcomeText(clinic: ClinicTemplate): string {
  return [
    "Your Smile. Our Priority.",
    `Welcome to ${clinic.name}`,
    "",
    "Hello!",
    "",
    "Thank you for reaching out to us through Facebook. We're excited to hear from you!",
    `At ${clinic.name}, our friendly team is here to help you and your family achieve a healthy, beautiful smile.`,
    "",
    "Our Dental Services",
    ...SERVICES.map((service) => `- ${service}`),
    "",
    "Give us a call or simply reply to this message. Our friendly team will be happy to answer your questions and help you book an appointment.",
    "",
    `CALL US TODAY ${clinic.phone}`,
    "",
    "We look forward to welcoming you and your family!",
    "Warm regards,",
    `${clinic.name} Team`,
    "",
    "VISIT OUR OFFICE",
    clinic.address,
    `Office Hours: ${clinic.hours}`,
    `${clinic.phone} | ${clinic.websiteHref}`,
    "New Patients Welcome",
  ].join("\n");
}

export const WHATSAPP_SCHEMA = `
CREATE TABLE IF NOT EXISTS welcome_whatsapp (
  lead_id VARCHAR(64) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  clinic VARCHAR(32) NOT NULL,
  status VARCHAR(16) NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  wamid VARCHAR(128),
  delivery_status VARCHAR(16),
  error TEXT,
  sent_at DATETIME,
  updated_at DATETIME NOT NULL,
  PRIMARY KEY (lead_id)
)`;

export function logoFile(clinic: ClinicTemplate): string | null {
  const path = join(ROOT, "assets", "email", clinic.logoFile);
  return existsSync(path) ? path : null;
}

export interface WelcomeContent {
  subject: string;
  html: string;
  text: string;
  attachments: Array<{ filename: string; path: string; cid: string }>;
}

export function renderWelcome(clinic: ClinicTemplate): WelcomeContent {
  const logo = logoFile(clinic);
  const services = SERVICES.map(
    (service) =>
      `<tr><td style="padding:5px 28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:${clinic.text};">` +
      `<span style="color:${clinic.bullet};font-size:16px;">&#9679;</span>&nbsp;&nbsp;${escapeHtml(service)}</td></tr>`,
  ).join("");
  const logoRow = logo
    ? `<tr><td align="center" style="padding:28px 24px 18px 24px;background:#ffffff;">` +
      `<img src="cid:clinic-logo" width="${clinic.logoWidth}" alt="${escapeHtml(clinic.name)}" style="display:block;border:0;outline:none;text-decoration:none;max-width:${clinic.logoWidth}px;height:auto;">` +
      `</td></tr>`
    : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:0;background:#f4f4f4;">
  <div style="display:none;max-height:0;overflow:hidden;">Thank you for reaching out to ${escapeHtml(clinic.name)} through Facebook.</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;margin:0;padding:24px 0;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:#ffffff;">
        ${logoRow}
        <tr><td align="center" style="background:${clinic.banner};padding:26px 28px 22px 28px;">
          <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:28px;line-height:34px;font-weight:bold;color:#ffffff;">Your Smile. Our Priority.</p>
          <p style="margin:8px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:22px;color:#ffffff;">Welcome to ${escapeHtml(clinic.name)}</p>
        </td></tr>
        <tr><td style="padding:28px 32px 8px 32px;font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:26px;font-weight:bold;color:${clinic.text};">Hello!</td></tr>
        <tr><td style="padding:0 32px 8px 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:${clinic.text};">Thank you for reaching out to us through Facebook. We're excited to hear from you!</td></tr>
        <tr><td style="padding:0 32px 22px 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:${clinic.text};">At ${escapeHtml(clinic.name)}, our friendly team is here to help you and your family achieve a healthy, beautiful smile.</td></tr>
        <tr><td style="padding:0 32px 22px 32px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${clinic.panel};border-radius:16px;">
            <tr><td style="padding:20px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:24px;font-weight:bold;color:${clinic.heading};">Our Dental Services</td></tr>
            ${services}
            <tr><td style="height:16px;font-size:0;line-height:0;">&nbsp;</td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:0 32px 18px 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:${clinic.text};">Give us a call or simply reply to this email. Our friendly team will be happy to answer your questions and help you book an appointment.</td></tr>
        <tr><td style="padding:0 32px 22px 32px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr><td align="center" bgcolor="${clinic.banner}" style="background:${clinic.banner};border-radius:12px;padding:16px 18px;">
              <a href="${clinic.phoneHref}" style="color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;">
                <span style="display:block;font-size:13px;line-height:18px;font-weight:bold;letter-spacing:1px;">CALL US TODAY</span>
                <span style="display:block;font-size:28px;line-height:34px;font-weight:bold;margin-top:4px;">${escapeHtml(clinic.phone)}</span>
              </a>
            </td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:0 32px 4px 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:${clinic.text};">We look forward to welcoming you and your family!</td></tr>
        <tr><td style="padding:0 32px 0 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;color:${clinic.text};">Warm regards,</td></tr>
        <tr><td style="padding:0 32px 28px 32px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:24px;font-weight:bold;color:${clinic.text};">${escapeHtml(clinic.name)} Team</td></tr>
        <tr><td align="center" style="background:${clinic.footer};padding:26px 28px 28px 28px;">
          <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:22px;font-weight:bold;letter-spacing:1px;color:${clinic.accent};">VISIT OUR OFFICE</p>
          <p style="margin:12px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:22px;color:#ffffff;">${escapeHtml(clinic.address)}</p>
          <p style="margin:8px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#ffffff;">Office Hours: ${escapeHtml(clinic.hours)}</p>
          <p style="margin:8px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#ffffff;">${escapeHtml(clinic.phone)}&nbsp;&nbsp;|&nbsp;&nbsp;<a href="${clinic.websiteHref}" style="color:#ffffff;text-decoration:underline;">${escapeHtml(clinic.websiteLabel)}</a></p>
          <p style="margin:16px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;font-weight:bold;color:${clinic.accent};">New Patients Welcome</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  const text = [
    "Your Smile. Our Priority.",
    `Welcome to ${clinic.name}`,
    "",
    "Hello!",
    "",
    "Thank you for reaching out to us through Facebook. We're excited to hear from you!",
    `At ${clinic.name}, our friendly team is here to help you and your family achieve a healthy, beautiful smile.`,
    "",
    "Our Dental Services",
    ...SERVICES.map((service) => `- ${service}`),
    "",
    "Give us a call or simply reply to this email. Our friendly team will be happy to answer your questions and help you book an appointment.",
    "",
    `CALL US TODAY ${clinic.phone}`,
    "",
    "We look forward to welcoming you and your family!",
    "Warm regards,",
    `${clinic.name} Team`,
    "",
    "VISIT OUR OFFICE",
    clinic.address,
    `Office Hours: ${clinic.hours}`,
    `${clinic.phone} | ${clinic.websiteHref}`,
    "New Patients Welcome",
  ].join("\n");
  return {
    subject: clinic.subject,
    html,
    text,
    attachments: logo ? [{ filename: clinic.logoFile, path: logo, cid: "clinic-logo" }] : [],
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
