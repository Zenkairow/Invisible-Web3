export type RailName = "sandbox" | "razorpayx";

export type CanonicalWebhookEventType =
  | "COLLECT_AUTHORIZED"
  | "BANK_SETTLED"
  | "COLLECT_FAILED"
  | "PAYOUT_PROCESSING"
  | "PAYOUT_SETTLED"
  | "PAYOUT_FAILED"
  | "NAME_MISMATCH";

export interface CollectIntentInput {
  intentId: string;
  amountInrPaisa: bigint;
  customerName: string;
  customerEmail: string;
  purpose: string;
}

export interface CollectIntentOutput {
  providerRef: string;
  upiUri: string;
  qrSvg: string;
  expiresAt: Date;
}

export interface PayoutIntentInput {
  intentId: string;
  amountInrPaisa: bigint;
  destinationVpa: string;
  beneficiaryName: string;
  chaosMode?: string | null;
}

export interface PayoutIntentOutput {
  providerRef: string;
  status: "PROCESSING" | "SETTLED" | "FAILED";
}

export interface VerifiedWebhookEvent {
  provider: RailName;
  externalEventId: string;
  eventType: CanonicalWebhookEventType;
  providerRef: string;
  intentId?: string;
  utrRef?: string;
  amountInrPaisa?: bigint;
  failureReason?: string;
  rawPayload: Record<string, unknown>;
  signatureHeader?: string;
}

/**
 * Pluggable fiat payment-rail port.
 * Swap SandboxRailProvider <-> RazorpayXProvider / SetuProvider via FIAT_RAIL_MODE env.
 */
export interface FiatRailProvider {
  readonly name: RailName;
  createCollectIntent(input: CollectIntentInput): Promise<CollectIntentOutput>;
  createPayoutIntent(input: PayoutIntentInput): Promise<PayoutIntentOutput>;
  verifyWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>
  ): { valid: boolean; reason?: string; event?: VerifiedWebhookEvent };
}
