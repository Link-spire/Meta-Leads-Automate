import { Controller, Get, Headers, HttpCode, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { LeadDatabase } from "./db";
import { validWebhookSignature, verifyWebhookChallenge, webhookStatuses } from "./whatsapp";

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
}
