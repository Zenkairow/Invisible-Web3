import QRCode from "qrcode";
import crypto from "crypto";
import {
  CollectIntentInput,
  CollectIntentOutput,
  FiatRailProvider,
  PayoutIntentInput,
  PayoutIntentOutput,
  VerifiedWebhookEvent,
  CanonicalWebhookEventType,
} from "./FiatRailProvider";
import { getEnv } from "../../config/env";
import { verifyWebhookSignature } from "../../utils/crypto";
import { formatAtomic } from "../../utils/money";

export class SandboxRailProvider implements FiatRailProvider {
  readonly name = "sandbox" as const;

  async createCollectIntent(input: CollectIntentInput): Promise<CollectIntentOutput> {
    const providerRef = `sbx_col_${crypto.randomBytes(6).toString("hex")}`;
    const amountRupees = formatAtomic(input.amountInrPaisa, 2, 2);
    const note = encodeURIComponent(input.purpose.slice(0, 40));
    const upiUri = `upi://pay?pa=invisibleweb3@sandbox&pn=Invisible%20Web3&am=${amountRupees}&cu=INR&tr=${providerRef}&tn=${note}`;
    const qrSvg = await QRCode.toString(upiUri, {
      type: "svg",
      margin: 1,
      width: 220,
      color: { dark: "#0B0D10", light: "#FFFFFF" },
    });
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    return { providerRef, upiUri, qrSvg, expiresAt };
  }

  async createPayoutIntent(input: PayoutIntentInput): Promise<PayoutIntentOutput> {
    const providerRef = `sbx_pay_${crypto.randomBytes(6).toString("hex")}`;
    return { providerRef, status: "PROCESSING" };
  }

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>
  ): { valid: boolean; reason?: string; event?: VerifiedWebhookEvent } {
    const ts = firstHeader(headers["x-iw3-timestamp"]);
    const sig = firstHeader(headers["x-iw3-signature"]);
    const env = getEnv();

    const check = verifyWebhookSignature(rawBody, ts, sig, env.WEBHOOK_HMAC_SECRET);
    if (!check.valid) {
      return { valid: false, reason: check.reason };
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return { valid: false, reason: "Invalid JSON webhook payload" };
    }

    const eventType = String(parsed.eventType || "") as CanonicalWebhookEventType;
    const externalEventId = String(parsed.eventId || "");
    const providerRef = String(parsed.providerRef || "");
    if (!eventType || !externalEventId || !providerRef) {
      return { valid: false, reason: "Missing required webhook fields" };
    }

    return {
      valid: true,
      event: {
        provider: "sandbox",
        externalEventId,
        eventType,
        providerRef,
        intentId: parsed.intentId ? String(parsed.intentId) : undefined,
        utrRef: parsed.utrRef ? String(parsed.utrRef) : undefined,
        amountInrPaisa: parsed.amountInrPaisa ? BigInt(String(parsed.amountInrPaisa)) : undefined,
        failureReason: parsed.failureReason ? String(parsed.failureReason) : undefined,
        rawPayload: parsed,
        signatureHeader: sig,
      },
    };
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
