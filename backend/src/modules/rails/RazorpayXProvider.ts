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
import { safeEqualHex } from "../../utils/crypto";
import { SandboxRailProvider } from "./SandboxRailProvider";

/**
 * Production-ready adapter shell for RazorpayX / licensed Indian UPI PSP.
 * Activated via FIAT_RAIL_MODE=razorpayx once corporate API credentials are configured.
 */
export class RazorpayXProvider implements FiatRailProvider {
  readonly name = "razorpayx" as const;

  async createCollectIntent(_input: CollectIntentInput): Promise<CollectIntentOutput> {
    throw new Error(
      "RazorpayX live collect API requires corporate merchant credentials. Set FIAT_RAIL_MODE=sandbox for automated webhook demo."
    );
  }

  async createPayoutIntent(_input: PayoutIntentInput): Promise<PayoutIntentOutput> {
    throw new Error(
      "RazorpayX live payout API requires corporate merchant credentials. Set FIAT_RAIL_MODE=sandbox for automated webhook demo."
    );
  }

  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>
  ): { valid: boolean; reason?: string; event?: VerifiedWebhookEvent } {
    const secret = getEnv().RAZORPAYX_WEBHOOK_SECRET;
    if (!secret) return { valid: false, reason: "RAZORPAYX_WEBHOOK_SECRET not configured" };

    const sigRaw = headers["x-razorpay-signature"];
    const sig = Array.isArray(sigRaw) ? sigRaw[0] : sigRaw;
    if (!sig) return { valid: false, reason: "Missing x-razorpay-signature" };

    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    if (!safeEqualHex(expected, sig)) {
      return { valid: false, reason: "Invalid RazorpayX webhook signature" };
    }

    const body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    const rawEvent = String(body.event || "");
    const mapping: Record<string, CanonicalWebhookEventType> = {
      "qr_code.credited": "BANK_SETTLED",
      "payment.captured": "BANK_SETTLED",
      "payment.failed": "COLLECT_FAILED",
      "payout.processed": "PAYOUT_SETTLED",
      "payout.reversed": "PAYOUT_FAILED",
      "payout.rejected": "PAYOUT_FAILED",
    };

    const eventType = mapping[rawEvent];
    if (!eventType) return { valid: false, reason: `Unmapped event: ${rawEvent}` };

    const payloadObj = (body.payload ?? {}) as Record<string, any>;
    const entity =
      payloadObj?.payout?.entity ??
      payloadObj?.payment?.entity ??
      payloadObj?.qr_code?.entity ??
      {};

    return {
      valid: true,
      event: {
        provider: "razorpayx",
        externalEventId: String(headers["x-razorpay-event-id"] || entity.id || Date.now()),
        eventType,
        providerRef: String(entity.reference_id || entity.id || ""),
        utrRef: entity.utr ? String(entity.utr) : undefined,
        amountInrPaisa: entity.amount ? BigInt(String(entity.amount)) : undefined,
        failureReason: entity.failure_reason ? String(entity.failure_reason) : undefined,
        rawPayload: body,
        signatureHeader: sig,
      },
    };
  }
}

export function getActiveRailProvider(): FiatRailProvider {
  return getEnv().FIAT_RAIL_MODE === "razorpayx"
    ? new RazorpayXProvider()
    : new SandboxRailProvider();
}
