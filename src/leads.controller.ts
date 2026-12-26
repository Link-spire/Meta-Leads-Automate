import { Controller, Get, Headers, HttpCode, Post, Res } from "@nestjs/common";
import type { Response } from "express";
import { MISSING_CREDENTIALS, Settings } from "./config";
import { LeadDatabase } from "./db";
import { SyncService } from "./sync.service";

@Controller()
export class LeadsController {
  constructor(
    private readonly settings: Settings,
    private readonly database: LeadDatabase,
    private readonly syncService: SyncService,
  ) {}

  @Get("health")
  health() {
    return { ok: true };
  }

  @Get("privacy")
  privacy(@Res() response: Response) {
    response.type("html").send(PRIVACY_PAGE);
  }

  @Get()
  root() {
    return this.database.status(this.settings);
  }

  @Get("status")
  status() {
    return this.database.status(this.settings);
  }

  @Post("sync")
  @HttpCode(200)
  async sync(@Headers("x-api-key") apiKey: string | undefined, @Res({ passthrough: true }) response: Response) {
    if (this.settings.apiKey && apiKey !== this.settings.apiKey) {
      response.status(401);
      return { error: "Invalid API key" };
    }
    if (!this.settings.credentialsReady) {
      response.status(400);
      return { error: MISSING_CREDENTIALS };
    }
    const result = await this.syncService.run();
    if (result.status === "busy") response.status(409);
    else if (result.status !== "ok") response.status(502);
    return result;
  }
}

const PRIVACY_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Privacy Policy | Suncity Dental Care and Mi Dental Care</title>
</head>
<body style="margin:0;font-family:Arial,Helvetica,sans-serif;color:#222;background:#f7f7f7;">
  <main style="max-width:760px;margin:0 auto;padding:32px 20px 48px;background:#fff;">
    <h1>Privacy Policy</h1>
    <p>This policy explains how Suncity Dental Care and Mi Dental Care use information submitted through Facebook lead forms.</p>
    <h2>Information we collect</h2>
    <p>When you submit a lead form, we may receive your name, phone number, email address, and the answers you provide on that form.</p>
    <h2>How we use it</h2>
    <p>We use this information to respond to your inquiry, contact you about dental services, and send a welcome message by email or WhatsApp when those channels are enabled.</p>
    <h2>Who we share it with</h2>
    <p>We use service providers to store lead records and to deliver email and WhatsApp messages, including Meta. We do not sell your personal information.</p>
    <h2>How long we keep it</h2>
    <p>We keep lead information for as long as needed to respond to your inquiry and to meet clinic record requirements.</p>
    <h2>Your choices</h2>
    <p>You can ask us to update or delete your information, or to stop contacting you, by calling or visiting the clinic you contacted.</p>
    <h2>Contact</h2>
    <p>Suncity Dental Care<br>2761 Markham Road, Unit B9, Scarborough, ON M1X 0A4<br>416-291-4440<br>www.suncitydentalcare.ca</p>
    <p>Mi Dental Care<br>200 Finch Avenue West, Suite 104, North York, ON M2R 3W4<br>416-291-4440<br>www.midentalcare.ca</p>
  </main>
</body>
</html>`;
