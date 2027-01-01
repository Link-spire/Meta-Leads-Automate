import { Body, Controller, Get, Headers, HttpCode, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { LeadDatabase } from "./db";
import {
  apiKeyFromAuthorization,
  parseCustomWhatsAppRequest,
  sendCustomWhatsApp,
  validWebhookSignature,
  verifyWebhookChallenge,
  webhookStatuses,
  whatsappApiKeyMatches,
} from "./whatsapp";

@Controller("whatsapp")
export class WhatsAppController {
  constructor(private readonly database: LeadDatabase) {}

  @Get("webhook")
  verify(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const challenge = verifyWebhookChallenge(query, (process.env.WHATSAPP_VERIFY_TOKEN ?? "").trim());
    if (!challenge) {
      response.status(403).send("Verify token does not match");
      return;
    }
    response.status(200).type("text/plain").send(challenge);
  }

  @Post("webhook")
  @HttpCode(200)
  async receive(
    @Req() request: Request & { rawBody?: Buffer },
    @Headers("x-hub-signature-256") signature: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const secret = (process.env.WHATSAPP_APP_SECRET ?? "").trim();
    const raw = request.rawBody;
    if (!secret || !raw || !validWebhookSignature(raw, signature, secret)) {
      response.status(403);
      return { error: "Invalid WhatsApp signature" };
    }
    for (const item of webhookStatuses(request.body)) {
      await this.database.updateWhatsAppDelivery(item.wamid, item.status, item.error);
      console.log(`WhatsApp delivery ${item.status} for ${item.wamid}`);
    }
    return { ok: true };
  }

  @Post("send")
  @HttpCode(200)
  async sendCustom(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const expected = (process.env.WHATSAPP_API_KEY ?? "").trim();
    if (!expected) {
      response.status(503);
      return { error: "WHATSAPP_API_KEY is not set." };
    }
    if (!whatsappApiKeyMatches(apiKeyFromAuthorization(authorization), expected)) {
      response.status(401);
      return { error: "Invalid authorization key" };
    }
    const parsed = parseCustomWhatsAppRequest(body);
    if ("error" in parsed) {
      response.status(400);
      return parsed;
    }
    try {
      const result = await sendCustomWhatsApp({
        clinic: "suncity",
        phones: parsed.numbers,
        text: parsed.message,
      });
      if (result.failed && result.sent === 0) response.status(502);
      return result;
    } catch (error) {
      response.status(502);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}
