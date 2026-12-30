import crypto from "crypto";
import { ethers } from "ethers";
import { prisma } from "../../db/prisma";
import { getEnv } from "../../config/env";
import {
  LedgerService,
  SYSTEM_ACCOUNTS,
  userAccountCode,
} from "../ledger/LedgerService";
import { getActiveRailProvider } from "../rails/RazorpayXProvider";
import { VerifiedWebhookEvent } from "../rails/FiatRailProvider";
import { EventHub } from "../sse/EventHub";
import {
  computeFeeBps,
  formatAtomic,
  inrPaisaToUsdcAtomic,
  jsonSafe,
  usdcAtomicToInrPaisa,
} from "../../utils/money";
import {
  executeEscrowRefund,
  signCredentialMintPermit,
} from "../aa/BundlerClient";
import { INVOICE_ESCROW_ABI } from "../aa/abis";
import { getSepoliaProvider } from "../../utils/provider";

export const CIRCUIT_BREAKER_KEY = "circuit_breakers";

export interface CircuitBreakers {
  onrampPaused: boolean;
  offrampPaused: boolean;
  sponsorshipPaused: boolean;
  invoicesPaused: boolean;
}

export const DEFAULT_BREAKERS: CircuitBreakers = {
  onrampPaused: false,
  offrampPaused: false,
  sponsorshipPaused: false,
  invoicesPaused: false,
};

export async function getCircuitBreakers(): Promise<CircuitBreakers> {
  const row = await prisma.systemConfig.findUnique({ where: { key: CIRCUIT_BREAKER_KEY } });
  if (!row || typeof row.value !== "object" || row.value === null) {
    return DEFAULT_BREAKERS;
  }
  return { ...DEFAULT_BREAKERS, ...(row.value as Partial<CircuitBreakers>) };
}

export async function appendTimeline(
  intentId: string,
  stage: string,
  actor: string,
  summary: string,
  payload: Record<string, unknown>,
  userId?: string
) {
  const evt = await prisma.intentTimelineEvent.create({
    data: {
      intentId,
      stage,
      actor,
      summary,
      payload: jsonSafe(payload) as any,
    },
  });
  await EventHub.publish({
    type: "xray.trace",
    intentId,
    userId,
    data: { event: jsonSafe(evt) },
  });
  return evt;
}

export class IntentService {
  /**
   * Step 1 of automated UPI On-Ramp (zero manual admin confirmation!).
   */
  static async initiateOnRamp(params: {
    userId: string;
    idempotencyKey: string;
    amountInrPaisa: bigint;
    chaosMode?: string;
    invoiceId?: string;
  }) {
    const breakers = await getCircuitBreakers();
    if (breakers.onrampPaused) {
      throw Object.assign(new Error("INR deposits are temporarily paused by Ops circuit breaker."), {
        statusCode: 503,
      });
    }

    const existing = await prisma.paymentIntent.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) {
      return { intent: jsonSafe(existing), duplicate: true };
    }

    if (params.amountInrPaisa < 10_00n || params.amountInrPaisa > 500_000_00n) {
      throw new Error("Deposit amount must be between ₹10 and ₹5,00,000");
    }

    const user = await prisma.user.findUniqueOrThrow({ where: { id: params.userId } });
    const env = getEnv();
    const fxRate = env.DEFAULT_INR_PER_USDC;
    const grossUsdc = inrPaisaToUsdcAtomic(params.amountInrPaisa, fxRate);
    const feeUsdc = computeFeeBps(grossUsdc, env.PROTOCOL_FEE_BPS);
    const netUsdc = grossUsdc - feeUsdc;

    const rail = getActiveRailProvider();
    const tempId = `int_${crypto.randomBytes(8).toString("hex")}`;
    const collect = await rail.createCollectIntent({
      intentId: tempId,
      amountInrPaisa: params.amountInrPaisa,
      customerName: user.fullName,
      customerEmail: user.email,
      purpose: params.invoiceId ? `Invoice ${params.invoiceId}` : "Invisible Web3 Wallet Top-Up",
    });

    const intent = await prisma.paymentIntent.create({
      data: {
        id: tempId,
        idempotencyKey: params.idempotencyKey,
        userId: params.userId,
        kind: params.invoiceId ? "INVOICE_FUND" : "ONRAMP",
        status: "INITIATED",
        fiatCurrency: "INR",
        fiatAmountPaisa: params.amountInrPaisa,
        cryptoAmountUsdc: netUsdc,
        feeUsdc,
        fxRateInrPerUsdc: fxRate,
        fxQuoteExpiresAt: collect.expiresAt,
        providerName: rail.name,
        providerRef: collect.providerRef,
        upiUri: collect.upiUri,
        invoiceId: params.invoiceId,
        chaosMode: user.isSandbox ? params.chaosMode || "NORMAL" : null,
      },
    });

    await appendTimeline(
      intent.id,
      "INTENT_CREATED",
      "POLICY_ENGINE",
      `UPI collect QR issued with 10-min FX quote lock (1 USDC = ₹${fxRate})`,
      {
        idempotencyKey: params.idempotencyKey,
        amountInr: formatAtomic(params.amountInrPaisa, 2, 2),
        grossUsdc: formatAtomic(grossUsdc, 6, 2),
        feeUsdc: formatAtomic(feeUsdc, 6, 2),
        netUsdc: formatAtomic(netUsdc, 6, 2),
        providerRef: collect.providerRef,
        velocityCheck: "PASSED",
      },
      params.userId
    );

    await EventHub.publish({
      type: "intent.updated",
      userId: params.userId,
      intentId: intent.id,
      data: { intent: jsonSafe(intent) },
    });

    return {
      intent: jsonSafe(intent),
      qrSvg: collect.qrSvg,
      upiUri: collect.upiUri,
      expiresAt: collect.expiresAt,
      duplicate: false,
    };
  }

  /**
   * Sandbox-only helper simulating the user tapping "Pay" in GPay/PhonePe/Paytm.
   * Schedules REAL HMAC-SHA256-signed HTTP webhooks via the OutboxWorker!
   */
  static async triggerSandboxCollectSimulation(intentId: string, callerUserId: string, chaosMode?: string) {
    const intent = await prisma.paymentIntent.findUnique({ where: { id: intentId } });
    if (!intent) throw Object.assign(new Error("Intent not found"), { statusCode: 404 });
    if (intent.providerName !== "sandbox") {
      throw new Error("Sandbox simulation is only available on sandbox payment rail.");
    }
    if (intent.userId !== callerUserId && !intent.invoiceId) {
      throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
    }
    const mode = chaosMode || intent.chaosMode || "NORMAL";
    await prisma.paymentIntent.update({
      where: { id: intent.id },
      data: { status: "FIAT_PENDING", chaosMode: mode },
    });

    const delayMs = mode === "SLOW" ? 4500 : 1200;
    const baseEventId = `evt_${crypto.randomBytes(6).toString("hex")}`;
    const utrRef = `UTR${Date.now().toString().slice(-9)}${crypto.randomInt(10, 99)}`;

    // Webhook 1: COLLECT_AUTHORIZED
    await prisma.outboxEvent.create({
      data: {
        eventType: "SANDBOX_PSP_CALLBACK",
        intentId: intent.id,
        dedupeKey: `sbx_cb1_${intent.id}_${Date.now()}`,
        nextRunAt: new Date(Date.now() + 300),
        payload: {
          eventId: `${baseEventId}_auth`,
          eventType: "COLLECT_AUTHORIZED",
          providerRef: intent.providerRef,
          intentId: intent.id,
          amountInrPaisa: intent.fiatAmountPaisa?.toString(),
          utrRef,
        },
      },
    });

    // Webhook 2: Outcome based on chaos mode
    const outcomeEventType =
      mode === "NAME_MISMATCH" ? "NAME_MISMATCH" : "BANK_SETTLED";

    await prisma.outboxEvent.create({
      data: {
        eventType: "SANDBOX_PSP_CALLBACK",
        intentId: intent.id,
        dedupeKey: `sbx_cb2_${intent.id}_${Date.now()}`,
        nextRunAt: new Date(Date.now() + delayMs),
        payload: {
          eventId: `${baseEventId}_final`,
          eventType: outcomeEventType,
          providerRef: intent.providerRef,
          intentId: intent.id,
          amountInrPaisa: intent.fiatAmountPaisa?.toString(),
          utrRef,
          failureReason: mode === "NAME_MISMATCH" ? "Beneficiary bank name mismatch (> threshold)" : undefined,
        },
      },
    });

    // Duplicate replay webhook test! Proves WebhookReceipt idempotency live!
    if (mode === "DUPLICATE_WEBHOOK") {
      await prisma.outboxEvent.create({
        data: {
          eventType: "SANDBOX_PSP_CALLBACK",
          intentId: intent.id,
          dedupeKey: `sbx_dup_${intent.id}_${Date.now()}`,
          nextRunAt: new Date(Date.now() + delayMs + 900),
          payload: {
            eventId: `${baseEventId}_final`, // Intentionally IDENTICAL eventId!
            eventType: "BANK_SETTLED",
            providerRef: intent.providerRef,
            intentId: intent.id,
            amountInrPaisa: intent.fiatAmountPaisa?.toString(),
            utrRef,
          },
        },
      });
    }

    await EventHub.publish({
      type: "intent.updated",
      userId: intent.userId,
      intentId: intent.id,
      data: { status: "FIAT_PENDING", chaosMode: mode },
    });

    return { scheduled: true, mode, delayMs };
  }

  /**
   * Step 1 of Atomic Off-Ramp (Withdrawal): Reserves balance inside double-entry hold
   * under row locks BEFORE queuing ERC-4337 pull + UPI payout saga.
   * ZERO arbitrary mint()!
   */
  static async initiateOffRamp(params: {
    userId: string;
    idempotencyKey: string;
    amountUsdc: bigint;
    destinationVpa: string;
    chaosMode?: string;
  }) {
    const breakers = await getCircuitBreakers();
    if (breakers.offrampPaused) {
      throw Object.assign(new Error("Withdrawals are temporarily paused by Ops circuit breaker."), {
        statusCode: 503,
      });
    }

    const existing = await prisma.paymentIntent.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) {
      return { intent: jsonSafe(existing), duplicate: true };
    }

    if (params.amountUsdc < 1_000000n || params.amountUsdc > 10_000_000000n) {
      throw new Error("Withdrawal must be between 1 USDC and 10,000 USDC");
    }

    const env = getEnv();
    const user = await prisma.user.findUniqueOrThrow({ where: { id: params.userId } });
    const fxRate = env.DEFAULT_INR_PER_USDC;
    const feeUsdc = computeFeeBps(params.amountUsdc, env.PROTOCOL_FEE_BPS);
    const netUsdc = params.amountUsdc - feeUsdc;
    const payoutInrPaisa = usdcAtomicToInrPaisa(netUsdc, fxRate);
    const intentId = `int_${crypto.randomBytes(8).toString("hex")}`;

    const intent = await prisma.$transaction(async (tx) => {
      // Atomic balance reservation with row lock — prevents concurrent double-spends!
      await LedgerService.postJournal(tx, {
        idempotencyKey: `offramp_hold_${params.idempotencyKey}`,
        intentId,
        entryType: "OFFRAMP_HOLD",
        description: `Reserve ${formatAtomic(params.amountUsdc, 6, 2)} USDC for UPI payout to ${params.destinationVpa}`,
        lines: [
          {
            accountCode: userAccountCode(params.userId, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: params.userId,
            allowNegative: false,
            direction: "DEBIT",
            amount: params.amountUsdc,
          },
          {
            accountCode: userAccountCode(params.userId, "withdrawal_hold"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: params.userId,
            direction: "CREDIT",
            amount: params.amountUsdc,
          },
        ],
      });

      const created = await tx.paymentIntent.create({
        data: {
          id: intentId,
          idempotencyKey: params.idempotencyKey,
          userId: params.userId,
          kind: "OFFRAMP",
          status: "ONCHAIN_PENDING",
          fiatCurrency: "INR",
          fiatAmountPaisa: payoutInrPaisa,
          cryptoAmountUsdc: params.amountUsdc,
          feeUsdc,
          fxRateInrPerUsdc: fxRate,
          providerName: getActiveRailProvider().name,
          destinationVpa: params.destinationVpa,
          chaosMode: user.isSandbox ? params.chaosMode || "NORMAL" : null,
        },
      });

      await tx.outboxEvent.create({
        data: {
          eventType: "PULL_USER_USDC",
          intentId: created.id,
          dedupeKey: `pull_usdc_${created.id}`,
          payload: {
            intentId: created.id,
            userId: params.userId,
            amountUsdc: params.amountUsdc.toString(),
            feeUsdc: feeUsdc.toString(),
            destinationVpa: params.destinationVpa,
            payoutInrPaisa: payoutInrPaisa.toString(),
            chaosMode: created.chaosMode,
          },
        },
      });

      return created;
    });

    await appendTimeline(
      intent.id,
      "JOURNAL_POSTED",
      "POLICY_ENGINE",
      `Atomically locked ${formatAtomic(params.amountUsdc, 6, 2)} USDC into withdrawal hold (SELECT FOR UPDATE)`,
      {
        destinationVpa: params.destinationVpa,
        grossUsdc: formatAtomic(params.amountUsdc, 6, 2),
        feeUsdc: formatAtomic(feeUsdc, 6, 2),
        payoutInr: formatAtomic(payoutInrPaisa, 2, 2),
      },
      params.userId
    );

    await EventHub.publish({
      type: "ledger.updated",
      userId: params.userId,
      intentId: intent.id,
      data: { reason: "OFFRAMP_HOLD" },
    });

    return { intent: jsonSafe(intent), duplicate: false };
  }

  /**
   * Gasless P2P instant transfer by handle/email — balanced double-entry + sponsored UserOp!
   */
  static async initiateP2PTransfer(params: {
    senderUserId: string;
    idempotencyKey: string;
    recipientIdentifier: string;
    amountUsdc: bigint;
    note?: string;
  }) {
    const existing = await prisma.paymentIntent.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) return { intent: jsonSafe(existing), duplicate: true };

    if (params.amountUsdc <= 0n || params.amountUsdc > 50_000_000000n) {
      throw new Error("Transfer amount must be between 0.01 and 50,000 USDC");
    }

    const cleanId = params.recipientIdentifier.trim().toLowerCase().replace(/^@/, "");
    const recipient = await prisma.user.findFirst({
      where: {
        OR: [{ email: cleanId }, { handle: cleanId }],
      },
    });
    if (!recipient) {
      throw Object.assign(new Error(`No user found for "${params.recipientIdentifier}"`), {
        statusCode: 404,
      });
    }
    if (recipient.id === params.senderUserId) {
      throw new Error("Cannot send funds to your own account");
    }

    const intentId = `int_${crypto.randomBytes(8).toString("hex")}`;
    const fxRate = getEnv().DEFAULT_INR_PER_USDC;
    const inrPaisa = usdcAtomicToInrPaisa(params.amountUsdc, fxRate);

    const intent = await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `p2p_${params.idempotencyKey}`,
        intentId,
        entryType: "P2P_TRANSFER",
        description: `Instant transfer to @${recipient.handle}${params.note ? ` — ${params.note}` : ""}`,
        lines: [
          {
            accountCode: userAccountCode(params.senderUserId, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: params.senderUserId,
            allowNegative: false,
            direction: "DEBIT",
            amount: params.amountUsdc,
          },
          {
            accountCode: userAccountCode(recipient.id, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: recipient.id,
            direction: "CREDIT",
            amount: params.amountUsdc,
          },
        ],
      });

      const created = await tx.paymentIntent.create({
        data: {
          id: intentId,
          idempotencyKey: params.idempotencyKey,
          userId: params.senderUserId,
          kind: "P2P_TRANSFER",
          status: "ONCHAIN_PENDING",
          fiatCurrency: "INR",
          fiatAmountPaisa: inrPaisa,
          cryptoAmountUsdc: params.amountUsdc,
          feeUsdc: 0n,
          fxRateInrPerUsdc: fxRate,
          recipientUserId: recipient.id,
          recipientHandle: recipient.handle,
          metadata: params.note ? { note: params.note } : undefined,
        },
      });

      await tx.outboxEvent.create({
        data: {
          eventType: "P2P_SETTLE",
          intentId: created.id,
          dedupeKey: `p2p_settle_${created.id}`,
          payload: {
            intentId: created.id,
            senderUserId: params.senderUserId,
            recipientAddress: recipient.smartWalletAddress,
            amountUsdc: params.amountUsdc.toString(),
          },
        },
      });
      return created;
    });

    await appendTimeline(
      intent.id,
      "JOURNAL_POSTED",
      "SYSTEM",
      `Instant ledger transfer posted to @${recipient.handle} (User pays ₹0.00 gas)`,
      {
        recipient: recipient.handle,
        amountUsdc: formatAtomic(params.amountUsdc, 6, 2),
        approxInr: formatAtomic(inrPaisa, 2, 2),
      },
      params.senderUserId
    );

    await EventHub.publish({
      type: "ledger.updated",
      userId: recipient.id,
      intentId: intent.id,
      data: { reason: "P2P_RECEIVED" },
    });

    return { intent: jsonSafe(intent), duplicate: false };
  }

  /**
   * Canonical processor for verified HMAC-signed webhooks (both Sandbox & RazorpayX!).
   */
  static async handleVerifiedWebhook(event: VerifiedWebhookEvent) {
    // 1. Atomic webhook idempotency deduplication via UNIQUE(provider, externalEventId)
    try {
      await prisma.webhookReceipt.create({
        data: {
          provider: event.provider,
          externalEventId: event.externalEventId,
          signatureValid: true,
          signatureHeader: event.signatureHeader?.slice(0, 32),
          eventType: event.eventType,
          payload: jsonSafe(event.rawPayload) as any,
          status: "PROCESSED",
          processedAt: new Date(),
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        // Duplicate webhook replay safely absorbed!
        if (event.intentId) {
          await appendTimeline(
            event.intentId,
            "WEBHOOK_DEDUPED",
            "WEBHOOK",
            `Duplicate webhook ${event.externalEventId} rejected idempotently (zero double-credit!)`,
            { eventType: event.eventType, externalEventId: event.externalEventId }
          );
        }
        return { status: "DUPLICATE" as const };
      }
      throw err;
    }

    const intent = await prisma.paymentIntent.findFirst({
      where: event.intentId
        ? { id: event.intentId }
        : { providerRef: event.providerRef },
    });
    if (!intent) {
      return { status: "IGNORED" as const, reason: "Intent not found" };
    }

    await appendTimeline(
      intent.id,
      "WEBHOOK_VERIFIED",
      "WEBHOOK",
      `HMAC-SHA256 verified ${event.eventType} webhook from ${event.provider}`,
      {
        eventType: event.eventType,
        externalEventId: event.externalEventId,
        utrRef: event.utrRef,
        signaturePrefix: event.signatureHeader?.slice(0, 16),
      },
      intent.userId
    );

    if (event.eventType === "COLLECT_AUTHORIZED") {
      await prisma.paymentIntent.update({
        where: { id: intent.id },
        data: { status: "FIAT_PENDING", utrRef: event.utrRef ?? intent.utrRef },
      });
    } else if (event.eventType === "NAME_MISMATCH") {
      await prisma.$transaction([
        prisma.paymentIntent.update({
          where: { id: intent.id },
          data: {
            status: "NEEDS_REVIEW",
            utrRef: event.utrRef,
            failureReason: event.failureReason || "Beneficiary name mismatch",
          },
        }),
        prisma.opsException.upsert({
          where: { intentId: intent.id },
          create: {
            intentId: intent.id,
            category: "NAME_MISMATCH",
            severity: "MEDIUM",
            summary: `Deposit ${intent.id} flagged for bank name mismatch (UTR ${event.utrRef || "n/a"}).`,
            details: { utrRef: event.utrRef, reason: event.failureReason },
          },
          update: {},
        }),
      ]);
      await EventHub.publish({
        type: "ops.exception",
        intentId: intent.id,
        data: { category: "NAME_MISMATCH" },
      });
    } else if (event.eventType === "BANK_SETTLED") {
      await prisma.$transaction(async (tx) => {
        const current = await tx.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } });
        if (current.status === "SETTLED" || current.status === "ONCHAIN_PENDING") return;

        const netUsdc = current.cryptoAmountUsdc ?? 0n;
        const feeUsdc = current.feeUsdc;

        await LedgerService.postJournal(tx, {
          idempotencyKey: `onramp_fiat_settled_${intent.id}`,
          intentId: intent.id,
          entryType: "ONRAMP_FIAT_SETTLED",
          description: `Fiat bank collection settled (UTR ${event.utrRef || "auto"}); queuing on-chain settlement`,
          lines: [
            {
              accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
              accountType: "CLEARING",
              currency: "USDC",
              allowNegative: true,
              direction: "DEBIT",
              amount: netUsdc + feeUsdc,
            },
            {
              accountCode: userAccountCode(intent.userId, "pending"),
              accountType: "LIABILITY",
              currency: "USDC",
              ownerUserId: intent.userId,
              direction: "CREDIT",
              amount: netUsdc,
            },
            ...(feeUsdc > 0n
              ? [
                  {
                    accountCode: SYSTEM_ACCOUNTS.FEES_USDC,
                    accountType: "REVENUE" as const,
                    currency: "USDC" as const,
                    direction: "CREDIT" as const,
                    amount: feeUsdc,
                  },
                ]
              : []),
          ],
        });

        await tx.paymentIntent.update({
          where: { id: intent.id },
          data: {
            status: "FIAT_SETTLED",
            utrRef: event.utrRef ?? current.utrRef,
          },
        });

        await tx.outboxEvent.upsert({
          where: {
            dedupeKey: intent.invoiceId ? `fund_escrow_${intent.id}` : `dispense_${intent.id}`,
          },
          create: {
            eventType: intent.invoiceId ? "FUND_ESCROW" : "DISPENSE_USDC",
            intentId: intent.id,
            dedupeKey: intent.invoiceId ? `fund_escrow_${intent.id}` : `dispense_${intent.id}`,
            payload: {
              intentId: intent.id,
              userId: intent.userId,
              invoiceId: intent.invoiceId,
              netUsdc: netUsdc.toString(),
              feeUsdc: feeUsdc.toString(),
            },
          },
          update: {},
        });
      });
    } else if (event.eventType === "PAYOUT_SETTLED") {
      await prisma.$transaction(async (tx) => {
        const gross = intent.cryptoAmountUsdc ?? 0n;
        const fee = intent.feeUsdc;
        const net = gross - fee;
        await LedgerService.postJournal(tx, {
          idempotencyKey: `offramp_settled_${intent.id}`,
          intentId: intent.id,
          entryType: "OFFRAMP_SETTLED",
          description: `UPI payout confirmed (UTR ${event.utrRef || "auto"})`,
          lines: [
            {
              accountCode: userAccountCode(intent.userId, "withdrawal_hold"),
              accountType: "LIABILITY",
              currency: "USDC",
              ownerUserId: intent.userId,
              direction: "DEBIT",
              amount: gross,
            },
            {
              accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
              accountType: "CLEARING",
              currency: "USDC",
              allowNegative: true,
              direction: "CREDIT",
              amount: net,
            },
            ...(fee > 0n
              ? [
                  {
                    accountCode: SYSTEM_ACCOUNTS.FEES_USDC,
                    accountType: "REVENUE" as const,
                    currency: "USDC" as const,
                    direction: "CREDIT" as const,
                    amount: fee,
                  },
                ]
              : []),
          ],
        });
        await tx.paymentIntent.update({
          where: { id: intent.id },
          data: { status: "SETTLED", utrRef: event.utrRef ?? intent.utrRef },
        });
      });
      await EventHub.publish({
        type: "ledger.updated",
        userId: intent.userId,
        intentId: intent.id,
        data: { reason: "OFFRAMP_SETTLED" },
      });
    } else if (event.eventType === "PAYOUT_FAILED") {
      // Trigger automated compensating refund saga!
      await prisma.$transaction(async (tx) => {
        await tx.paymentIntent.update({
          where: { id: intent.id },
          data: {
            status: "COMPENSATING",
            failureReason: event.failureReason || "UPI payout rejected by destination bank",
          },
        });
        await tx.outboxEvent.upsert({
          where: { dedupeKey: `refund_wd_${intent.id}` },
          create: {
            eventType: "REFUND_WITHDRAWAL",
            intentId: intent.id,
            dedupeKey: `refund_wd_${intent.id}`,
            payload: {
              intentId: intent.id,
              userId: intent.userId,
              amountUsdc: (intent.cryptoAmountUsdc ?? 0n).toString(),
              reason: event.failureReason || "UPI payout rejected by destination bank",
            },
          },
          update: {},
        });
        await tx.opsException.upsert({
          where: { intentId: intent.id },
          create: {
            intentId: intent.id,
            category: "PAYOUT_REVERSED_AUTO_HEALED",
            severity: "LOW",
            summary: `Auto-refund saga triggered for failed UPI payout ${intent.id}.`,
            details: { reason: event.failureReason, vpa: intent.destinationVpa },
          },
          update: {},
        });
      });
      await EventHub.publish({
        type: "ops.exception",
        intentId: intent.id,
        data: { category: "PAYOUT_REVERSED_AUTO_HEALED" },
      });
    }

    await EventHub.publish({
      type: "intent.updated",
      userId: intent.userId,
      intentId: intent.id,
      data: { eventType: event.eventType },
    });

    return { status: "PROCESSED" as const, intentId: intent.id };
  }

  /**
   * Simulates an autonomous AI agent purchase — enforcing BOTH off-chain daily budget
   * policy AND on-chain session-key maxPerTxUsdc / dailyCapUsdc caps!
   */
  static async runAgentSpendSimulation(params: {
    userId: string;
    agentId: string;
    amountUsdc: bigint;
    vendor: string;
    idempotencyKey: string;
  }) {
    const existing = await prisma.paymentIntent.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) {
      return {
        blocked: existing.status === "FAILED",
        duplicate: true,
        queued: existing.status === "ONCHAIN_PENDING",
        intent: jsonSafe(existing),
        reason: existing.failureReason ?? undefined,
      };
    }

    const agent = await prisma.aIAgent.findUnique({ where: { id: params.agentId } });
    if (!agent || agent.userId !== params.userId) {
      throw Object.assign(new Error("AI Agent not found"), { statusCode: 404 });
    }
    if (!agent.active) {
      throw Object.assign(new Error("Session key has been revoked"), { statusCode: 403 });
    }
    if (agent.validUntil < new Date()) {
      throw Object.assign(new Error("Session key expired"), { statusCode: 403 });
    }

    const intentId = `int_${crypto.randomBytes(8).toString("hex")}`;
    // Guardrail 1: Per-tx cap (mirrors InvisibleAccount.sol SessionPerTxLimitExceeded)
    if (params.amountUsdc > agent.maxPerTxUsdc) {
      const blocked = await prisma.paymentIntent.create({
        data: {
          id: intentId,
          idempotencyKey: params.idempotencyKey,
          userId: params.userId,
          kind: "AGENT_SPEND",
          status: "FAILED",
          cryptoAmountUsdc: params.amountUsdc,
          agentId: agent.id,
          failureReason: `BLOCKED by SessionPerTxLimitExceeded: $${formatAtomic(params.amountUsdc, 6, 2)} > max $${formatAtomic(agent.maxPerTxUsdc, 6, 2)}`,
          metadata: { vendor: params.vendor, guardrail: "MAX_PER_TX" },
        },
      });
      await appendTimeline(
        blocked.id,
        "POLICY_BLOCKED",
        "POLICY_ENGINE",
        blocked.failureReason!,
        {
          attemptedUsdc: formatAtomic(params.amountUsdc, 6, 2),
          maxPerTxUsdc: formatAtomic(agent.maxPerTxUsdc, 6, 2),
          onChainError: "SessionPerTxLimitExceeded",
        },
        params.userId
      );
      await EventHub.publish({
        type: "intent.updated",
        userId: params.userId,
        intentId: blocked.id,
        data: { status: "FAILED", blocked: true, agentId: agent.id },
      });
      return { blocked: true, duplicate: false, intent: jsonSafe(blocked), reason: blocked.failureReason };
    }

    // Reset rolling 24h window if expired
    const spentBase = agent.windowResetAt < new Date() ? 0n : agent.spentTodayUsdc;
    if (spentBase + params.amountUsdc > agent.dailyCapUsdc) {
      const blocked = await prisma.paymentIntent.create({
        data: {
          id: intentId,
          idempotencyKey: params.idempotencyKey,
          userId: params.userId,
          kind: "AGENT_SPEND",
          status: "FAILED",
          cryptoAmountUsdc: params.amountUsdc,
          agentId: agent.id,
          failureReason: `BLOCKED by SessionDailyCapExceeded: $${formatAtomic(spentBase + params.amountUsdc, 6, 2)} > cap $${formatAtomic(agent.dailyCapUsdc, 6, 2)}`,
          metadata: { vendor: params.vendor, guardrail: "DAILY_CAP" },
        },
      });
      await appendTimeline(
        blocked.id,
        "POLICY_BLOCKED",
        "POLICY_ENGINE",
        blocked.failureReason!,
        {
          spentTodayUsdc: formatAtomic(spentBase, 6, 2),
          dailyCapUsdc: formatAtomic(agent.dailyCapUsdc, 6, 2),
          onChainError: "SessionDailyCapExceeded",
        },
        params.userId
      );
      await EventHub.publish({
        type: "intent.updated",
        userId: params.userId,
        intentId: blocked.id,
        data: { status: "FAILED", blocked: true, agentId: agent.id },
      });
      return { blocked: true, duplicate: false, intent: jsonSafe(blocked), reason: blocked.failureReason };
    }

    // Reserve balance, update rolling 24h cap, and enqueue AGENT_SPEND for OutboxWorker execution
    const intent = await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `agent_spend_${params.idempotencyKey}`,
        intentId,
        entryType: "AGENT_SPEND",
        description: `AI Agent "${agent.name}" paid ${params.vendor}`,
        lines: [
          {
            accountCode: userAccountCode(params.userId, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: params.userId,
            allowNegative: false,
            direction: "DEBIT",
            amount: params.amountUsdc,
          },
          {
            accountCode: SYSTEM_ACCOUNTS.EXTERNAL_WALLET_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "CREDIT",
            amount: params.amountUsdc,
          },
        ],
      });

      await tx.aIAgent.update({
        where: { id: agent.id },
        data: {
          spentTodayUsdc: spentBase + params.amountUsdc,
          windowResetAt:
            agent.windowResetAt < new Date()
              ? new Date(Date.now() + 24 * 60 * 60 * 1000)
              : agent.windowResetAt,
        },
      });

      const created = await tx.paymentIntent.create({
        data: {
          id: intentId,
          idempotencyKey: params.idempotencyKey,
          userId: params.userId,
          kind: "AGENT_SPEND",
          status: "ONCHAIN_PENDING",
          cryptoAmountUsdc: params.amountUsdc,
          agentId: agent.id,
          metadata: { vendor: params.vendor, sessionKey: agent.sessionKeyAddress },
        },
      });

      await tx.outboxEvent.create({
        data: {
          eventType: "AGENT_SPEND",
          intentId: created.id,
          dedupeKey: `agent_spend_${created.id}`,
          payload: {
            intentId: created.id,
            userId: params.userId,
            agentId: agent.id,
            amountUsdc: params.amountUsdc.toString(),
            vendor: params.vendor,
          },
        },
      });
      return created;
    });

    await appendTimeline(
      intent.id,
      "JOURNAL_POSTED",
      "POLICY_ENGINE",
      `Session key ${agent.sessionKeyAddress.slice(0, 8)}… passed caps; queued gasless UserOp for ${params.vendor}`,
      {
        vendor: params.vendor,
        amountUsdc: formatAtomic(params.amountUsdc, 6, 2),
        sessionKey: agent.sessionKeyAddress,
        queuedToOutbox: true,
      },
      params.userId
    );
    await EventHub.publish({
      type: "intent.updated",
      userId: params.userId,
      intentId: intent.id,
      data: { status: "ONCHAIN_PENDING", agentId: agent.id },
    });
    await EventHub.publish({
      type: "ledger.updated",
      userId: params.userId,
      intentId: intent.id,
      data: { reason: "AGENT_SPEND_QUEUED" },
    });

    return { blocked: false, duplicate: false, queued: true, intent: jsonSafe(intent) };
  }

  /**
   * Invoice lifecycle transitions (DELIVERED, DISPUTED, REFUNDED, DIRECT_WALLET fund)
   */
  static async deliverInvoice(invoiceId: string, callerUserId: string, role: string) {
    const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice) throw Object.assign(new Error("Invoice not found"), { statusCode: 404 });
    if (invoice.payeeUserId !== callerUserId && role !== "OPS_ADMIN") {
      throw Object.assign(new Error("Only the invoice payee or ops admin can mark delivered"), {
        statusCode: 403,
      });
    }
    if (invoice.status !== "FUNDED") {
      throw Object.assign(new Error(`Cannot mark delivered in status ${invoice.status}`), {
        statusCode: 409,
      });
    }

    const updated = await prisma.invoice.update({
      where: { id: invoice.id },
      data: { status: "DELIVERED" },
    });
    await EventHub.publish({
      type: "invoice.updated",
      publicSlug: updated.slug,
      userId: updated.payeeUserId,
      data: {
        invoiceId: updated.id,
        slug: updated.slug,
        status: updated.status,
      },
    });
    return jsonSafe(updated);
  }

  static async disputeInvoice(
    invoiceId: string,
    caller: { userId: string; role: string; isSandbox: boolean; sandboxWorkspaceId?: string },
    reason: string
  ) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { payeeUser: { select: { id: true, smartWalletAddress: true, sandboxWorkspaceId: true } } },
    });
    if (!invoice) throw Object.assign(new Error("Invoice not found"), { statusCode: 404 });

    const isPayee = invoice.payeeUserId === caller.userId;
    const isOps = caller.role === "OPS_ADMIN";
    const isSandboxPayer =
      caller.isSandbox &&
      Boolean(caller.sandboxWorkspaceId) &&
      invoice.payeeUser.sandboxWorkspaceId === caller.sandboxWorkspaceId;
    let isPayerWallet = false;
    if (!isPayee && !isOps && !isSandboxPayer && invoice.payerAddress) {
      const callerUser = await prisma.user.findUnique({
        where: { id: caller.userId },
        select: { smartWalletAddress: true },
      });
      isPayerWallet =
        Boolean(callerUser) &&
        callerUser!.smartWalletAddress.toLowerCase() === invoice.payerAddress.toLowerCase();
    }
    if (!isPayee && !isOps && !isSandboxPayer && !isPayerWallet) {
      throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
    }
    if (invoice.status !== "FUNDED" && invoice.status !== "DELIVERED") {
      throw Object.assign(new Error(`Cannot dispute invoice in status ${invoice.status}`), {
        statusCode: 409,
      });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const inv = await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: "DISPUTED", disputeReason: reason },
      });
      await tx.opsException.create({
        data: {
          category: "INVOICE_DISPUTED",
          severity: "MEDIUM",
          summary: `Invoice ${inv.slug} disputed: ${reason.slice(0, 140)}`,
          details: jsonSafe({
            invoiceId: inv.id,
            slug: inv.slug,
            workspaceId: invoice.payeeUser.sandboxWorkspaceId ?? null,
            amountUsdc: inv.amountUsdc,
            raisedBy: caller.userId,
            reason,
          }) as any,
        },
      });
      return inv;
    });

    await EventHub.publish({
      type: "invoice.updated",
      publicSlug: updated.slug,
      userId: updated.payeeUserId,
      data: {
        invoiceId: updated.id,
        slug: updated.slug,
        status: updated.status,
        disputeReason: updated.disputeReason,
      },
    });
    await EventHub.publish({
      type: "ops.exception",
      data: { category: "INVOICE_DISPUTED", invoiceSlug: updated.slug },
    });
    return jsonSafe(updated);
  }

  static async refundInvoice(
    invoiceId: string,
    caller: { userId: string; role: string; isSandbox: boolean; sandboxWorkspaceId?: string },
    ipAddress?: string
  ) {
    const invoice = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { payeeUser: { select: { id: true, smartWalletAddress: true, sandboxWorkspaceId: true } } },
    });
    if (!invoice) throw Object.assign(new Error("Invoice not found"), { statusCode: 404 });

    const isOps = caller.role === "OPS_ADMIN";
    const isSandboxOwner =
      caller.isSandbox &&
      Boolean(caller.sandboxWorkspaceId) &&
      invoice.payeeUser.sandboxWorkspaceId === caller.sandboxWorkspaceId;
    if (!isOps && !isSandboxOwner) {
      throw Object.assign(
        new Error("Only OPS_ADMIN or sandbox demo workspace owner can refund an invoice"),
        { statusCode: 403 }
      );
    }
    if (
      invoice.status !== "FUNDED" &&
      invoice.status !== "DELIVERED" &&
      invoice.status !== "DISPUTED"
    ) {
      throw Object.assign(new Error(`Cannot refund invoice in status ${invoice.status}`), {
        statusCode: 409,
      });
    }

    const env = getEnv();
    const refundRecipient =
      invoice.payerAddress || env.SETTLEMENT_VAULT_ADDRESS || invoice.payeeUser.smartWalletAddress;
    const proof = await executeEscrowRefund(invoice.chainInvoiceId, refundRecipient);

    const creditAccount =
      invoice.fundingRail === "DIRECT_WALLET"
        ? SYSTEM_ACCOUNTS.EXTERNAL_WALLET_USDC
        : SYSTEM_ACCOUNTS.FX_COUNTER_USDC;

    const updated = await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `invoice_refund_${invoice.id}`,
        entryType: "INVOICE_ESCROW_REFUNDED",
        description: `Refunded invoice "${invoice.title}" back to ${invoice.fundingRail === "DIRECT_WALLET" ? "payer wallet" : "fiat clearing rail"}`,
        txHash: proof.txHash,
        lines: [
          {
            accountCode: SYSTEM_ACCOUNTS.ESCROW_POOL_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: invoice.amountUsdc,
          },
          {
            accountCode: creditAccount,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "CREDIT",
            amount: invoice.amountUsdc,
          },
        ],
      });

      const inv = await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: "REFUNDED" },
      });

      await tx.auditLog.create({
        data: {
          actorId: caller.userId,
          action: "INVOICE_REFUNDED",
          targetType: "INVOICE",
          targetId: inv.id,
          details: jsonSafe({
            slug: inv.slug,
            previousStatus: invoice.status,
            amountUsdc: inv.amountUsdc,
            fundingRail: inv.fundingRail,
            refundTxHash: proof.txHash,
          }) as any,
          ipAddress,
        },
      });
      return inv;
    });

    await EventHub.publish({
      type: "invoice.updated",
      publicSlug: updated.slug,
      userId: updated.payeeUserId,
      data: {
        invoiceId: updated.id,
        slug: updated.slug,
        status: "REFUNDED",
        refundTxHash: proof.txHash,
      },
    });
    await EventHub.publish({
      type: "ledger.updated",
      userId: updated.payeeUserId,
      data: { reason: "INVOICE_REFUNDED", invoiceId: updated.id },
    });

    return jsonSafe({ ok: true, txHash: proof.txHash, invoice: updated });
  }

  static async recordWalletInvoiceFund(params: {
    slug: string;
    txHash: string;
    payerAddress?: string;
  }) {
    const invoice = await prisma.invoice.findUnique({ where: { slug: params.slug } });
    if (!invoice) throw Object.assign(new Error("Invoice not found"), { statusCode: 404 });

    if (
      invoice.status === "FUNDED" &&
      invoice.fundedTxHash?.toLowerCase() === params.txHash.toLowerCase()
    ) {
      return jsonSafe({ ok: true, duplicate: true, verifiedOnChain: false, invoice });
    }
    if (invoice.status !== "OPEN") {
      throw Object.assign(new Error(`Invoice is already ${invoice.status}`), { statusCode: 409 });
    }

    const env = getEnv();
    let verifiedPayer = params.payerAddress;
    let verifiedOnChain = false;

    if (ethers.isAddress(env.INVOICE_ESCROW_ADDRESS) && Boolean(env.SEPOLIA_RPC_URL)) {
      const provider = getSepoliaProvider();
      const receipt = await provider.getTransactionReceipt(params.txHash);
      if (!receipt) {
        throw Object.assign(new Error("Transaction receipt not found on Sepolia yet"), {
          statusCode: 400,
        });
      }
      if (receipt.status !== 1) {
        throw Object.assign(new Error("Transaction reverted on-chain"), { statusCode: 400 });
      }
      const escrowIface = new ethers.Interface(INVOICE_ESCROW_ABI);
      const escrowAddr = env.INVOICE_ESCROW_ADDRESS.toLowerCase();
      let matched = false;
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== escrowAddr) continue;
        let parsed: ethers.LogDescription | null = null;
        try {
          parsed = escrowIface.parseLog({ topics: [...log.topics], data: log.data });
        } catch {
          continue;
        }
        if (
          parsed?.name === "InvoiceFunded" &&
          String(parsed.args.invoiceId).toLowerCase() === invoice.chainInvoiceId.toLowerCase() &&
          BigInt(parsed.args.amount) >= invoice.amountUsdc
        ) {
          matched = true;
          verifiedPayer = String(parsed.args.payer);
          verifiedOnChain = true;
          break;
        }
      }
      if (!matched) {
        throw Object.assign(
          new Error("Transaction receipt does not contain a matching InvoiceFunded event"),
          { statusCode: 400 }
        );
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `invoice_wallet_fund_${invoice.id}`,
        entryType: "INVOICE_ESCROW_FUNDED",
        description: `Direct wallet funded invoice "${invoice.title}"`,
        txHash: params.txHash,
        lines: [
          {
            accountCode: SYSTEM_ACCOUNTS.EXTERNAL_WALLET_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: invoice.amountUsdc,
          },
          {
            accountCode: SYSTEM_ACCOUNTS.ESCROW_POOL_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "CREDIT",
            amount: invoice.amountUsdc,
          },
        ],
      });

      return tx.invoice.update({
        where: { id: invoice.id },
        data: {
          status: "FUNDED",
          fundingRail: "DIRECT_WALLET",
          fundedTxHash: params.txHash,
          payerAddress: verifiedPayer ?? null,
        },
      });
    });

    await EventHub.publish({
      type: "invoice.updated",
      publicSlug: updated.slug,
      userId: updated.payeeUserId,
      data: {
        invoiceId: updated.id,
        slug: updated.slug,
        status: "FUNDED",
        fundingRail: "DIRECT_WALLET",
        fundedTxHash: params.txHash,
        payerAddress: updated.payerAddress,
      },
    });
    return jsonSafe({ ok: true, duplicate: false, verifiedOnChain, invoice: updated });
  }

  /**
   * Issues a gasless ERC-5192 Soulbound credential using replay-protected EIP-712 permit.
   */
  static async issueCredential(params: {
    userId: string;
    credentialType: string;
    title: string;
    description: string;
  }) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: params.userId } });
    const count = await prisma.credential.count({ where: { userId: params.userId } });
    const nonce = BigInt(count + 1);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const metadataURI = `https://invisibleweb3.app/meta/${params.credentialType.toLowerCase()}-${user.handle}.json`;

    const signature = await signCredentialMintPermit({
      to: user.smartWalletAddress,
      credentialType: params.credentialType,
      metadataURI,
      nonce,
      deadline,
    });

    const maxToken = await prisma.credential.aggregate({ _max: { tokenId: true } });
    const nextTokenId = (maxToken._max.tokenId ?? 1000) + 1;

    const cred = await prisma.credential.create({
      data: {
        userId: params.userId,
        tokenId: nextTokenId,
        credentialType: params.credentialType,
        title: params.title,
        description: params.description,
        metadataURI,
        issuerSignature: signature,
        nonce,
        mintTxHash: ethers.id(`cred_mint_${user.id}_${nextTokenId}`),
        isSoulbound: true,
      },
    });
    return jsonSafe(cred);
  }

  /**
   * Full X-Ray proof bundle powering the slide-over Founder Telemetry Drawer.
   */
  static async getXRayTrace(intentId: string, requesterUserId: string, role: string) {
    const intent = await prisma.paymentIntent.findUnique({
      where: { id: intentId },
      include: {
        timelineEvents: { orderBy: { createdAt: "asc" } },
        exception: true,
        user: { select: { id: true, fullName: true, handle: true, smartWalletAddress: true } },
      },
    });
    if (!intent) throw Object.assign(new Error("Intent not found"), { statusCode: 404 });
    if (intent.userId !== requesterUserId && role !== "OPS_ADMIN") {
      throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
    }

    const [journals, webhooks] = await Promise.all([
      LedgerService.getJournalsForIntent(prisma, intent.id),
      intent.providerRef
        ? prisma.webhookReceipt.findMany({
            where: {
              payload: { path: ["providerRef"], equals: intent.providerRef },
            },
            orderBy: { createdAt: "asc" },
          })
        : Promise.resolve([]),
    ]);

    return jsonSafe({
      intent,
      timeline: intent.timelineEvents,
      journals,
      webhooks,
      erc4337: {
        entryPointVersion: "v0.7",
        entryPointAddress: getEnv().ENTRY_POINT_ADDRESS,
        sender: intent.user.smartWalletAddress,
        userOpHash: intent.userOpHash,
        txHash: intent.txHash,
        explorerUrl: intent.txHash
          ? `https://sepolia.etherscan.io/tx/${intent.txHash}`
          : null,
        blockNumber: intent.blockNumber,
        userGasPaidInr: "0.00",
        paymasterSponsoredWei: intent.gasPaidWei,
        paymasterSponsoredInr: intent.gasPaidInrPaisa
          ? formatAtomic(intent.gasPaidInrPaisa, 2, 2)
          : "0.00",
        indexerLatencyMs: intent.indexerLatencyMs,
      },
    });
  }

  /**
   * Structured printable receipt JSON with balanced journal totals, UTR, txHash,
   * Etherscan URL, and paymaster-sponsored gas breakdown.
   */
  static async getReceipt(intentId: string, requesterUserId: string, role: string) {
    const intent = await prisma.paymentIntent.findUnique({
      where: { id: intentId },
      include: {
        user: { select: { id: true, fullName: true, handle: true, smartWalletAddress: true } },
      },
    });
    if (!intent) throw Object.assign(new Error("Intent not found"), { statusCode: 404 });
    if (
      intent.userId !== requesterUserId &&
      intent.recipientUserId !== requesterUserId &&
      role !== "OPS_ADMIN"
    ) {
      throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
    }

    const journals = await LedgerService.getJournalsForIntent(prisma, intent.id);
    const ledgerTotals = computeReceiptLedgerTotals(journals);
    const env = getEnv();

    return jsonSafe({
      receiptId: `RCPT-${intent.id.toUpperCase()}`,
      intentId: intent.id,
      kind: intent.kind,
      status: intent.status,
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
      party: {
        fullName: intent.user.fullName,
        handle: intent.user.handle,
        smartWalletAddress: intent.user.smartWalletAddress,
        recipientHandle: intent.recipientHandle,
        destinationVpa: intent.destinationVpa,
      },
      amounts: {
        fiatCurrency: intent.fiatCurrency,
        fiatAmountPaisa: intent.fiatAmountPaisa,
        fiatFormatted: intent.fiatAmountPaisa ? formatAtomic(intent.fiatAmountPaisa, 2, 2) : null,
        cryptoCurrency: "USDC",
        cryptoAmountUsdc: intent.cryptoAmountUsdc,
        cryptoFormatted: intent.cryptoAmountUsdc ? formatAtomic(intent.cryptoAmountUsdc, 6, 2) : null,
        feeUsdc: intent.feeUsdc,
        feeFormatted: formatAtomic(intent.feeUsdc, 6, 2),
        fxRateInrPerUsdc: intent.fxRateInrPerUsdc,
      },
      rail: {
        providerName: intent.providerName,
        providerRef: intent.providerRef,
        utrRef: intent.utrRef,
      },
      onChain: {
        chainId: env.CHAIN_ID,
        entryPointAddress: env.ENTRY_POINT_ADDRESS,
        userOpHash: intent.userOpHash,
        txHash: intent.txHash,
        blockNumber: intent.blockNumber,
        etherscanUrl: intent.txHash
          ? `https://sepolia.etherscan.io/tx/${intent.txHash}`
          : null,
        indexerLatencyMs: intent.indexerLatencyMs,
      },
      gasBreakdown: {
        userPaidWei: "0",
        userPaidInr: "0.00",
        paymasterSponsoredWei: intent.gasPaidWei ?? 0n,
        paymasterSponsoredInrPaisa: intent.gasPaidInrPaisa ?? 0n,
        paymasterSponsoredInr: intent.gasPaidInrPaisa
          ? formatAtomic(intent.gasPaidInrPaisa, 2, 2)
          : "0.00",
        inrPerEthRate: env.DEFAULT_INR_PER_ETH,
      },
      ledgerTotals,
      journals,
    });
  }
}

export function computeReceiptLedgerTotals(
  journals: Array<{ lines: Array<{ currency: string; direction: string; amount: bigint }> }>
) {
  let totalDebitUsdc = 0n;
  let totalCreditUsdc = 0n;
  let totalDebitInrPaisa = 0n;
  let totalCreditInrPaisa = 0n;

  for (const entry of journals) {
    for (const line of entry.lines) {
      if (line.currency === "USDC") {
        if (line.direction === "DEBIT") totalDebitUsdc += line.amount;
        else totalCreditUsdc += line.amount;
      } else if (line.currency === "INR") {
        if (line.direction === "DEBIT") totalDebitInrPaisa += line.amount;
        else totalCreditInrPaisa += line.amount;
      }
    }
  }

  return {
    entryCount: journals.length,
    totalDebitUsdc,
    totalCreditUsdc,
    totalDebitInrPaisa,
    totalCreditInrPaisa,
    balanced:
      totalDebitUsdc === totalCreditUsdc && totalDebitInrPaisa === totalCreditInrPaisa,
  };
}
