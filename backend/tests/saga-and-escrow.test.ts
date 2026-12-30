import { describe, it, expect, beforeEach, vi } from "vitest";
import { LedgerService, userAccountCode } from "../src/modules/ledger/LedgerService";
import type { InMemoryPrisma } from "./helpers/inMemoryPrisma";

vi.mock("../src/db/prisma", async () => {
  const { InMemoryPrisma: Impl } = await import("./helpers/inMemoryPrisma");
  return { prisma: new Impl() };
});

let mockDb: InMemoryPrisma;

vi.mock("../src/modules/aa/BundlerClient", async () => {
  const actual = await vi.importActual<any>("../src/modules/aa/BundlerClient");
  return {
    ...actual,
    computeSmartWalletAddress: vi.fn(async (owner: string) => owner),
    signCredentialMintPermit: vi.fn(async () => "0xsig_mock_permit"),
    executeVaultDispense: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "11".repeat(32),
      blockNumber: 7252001n,
      gasPaidWei: 140_000_000_000_000n,
      paymasterUsed: false,
    })),
    executeVaultRefundWithdrawal: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "22".repeat(32),
      blockNumber: 7252002n,
      gasPaidWei: 120_000_000_000_000n,
      paymasterUsed: false,
    })),
    executeVaultFundEscrow: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "33".repeat(32),
      blockNumber: 7252003n,
      gasPaidWei: 160_000_000_000_000n,
      paymasterUsed: false,
    })),
    executeSponsoredUserOp: vi.fn(async () => ({
      simulated: true,
      userOpHash: "0x" + "44".repeat(32),
      txHash: "0x" + "55".repeat(32),
      blockNumber: 7252004n,
      gasPaidWei: 180_000_000_000_000n,
      paymasterUsed: true,
    })),
  };
});

describe("Compensating refund saga, circuit breakers, webhook outcomes & AI Agent guardrails", () => {
  beforeEach(async () => {
    mockDb = (await import("../src/db/prisma")).prisma as unknown as InMemoryPrisma;
    mockDb.reset();
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = "test-jwt-secret-1234567890abcdef";
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "test-webhook-hmac-secret-123456";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
  });

  it("executes full OffRamp PAYOUT_FAILED compensating refund saga with zero balance loss", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { IntentService } = await import("../src/modules/intents/IntentService");
    const { OutboxWorker } = await import("../src/modules/worker/OutboxWorker");

    const sbx = await AuthService.launchFounderSandbox();
    const userId = sbx.user.id;
    const before = await LedgerService.getUserBalances(mockDb as any, userId);
    expect(before.availableUsdc).toBe(425_000000n);

    // 1. Initiate 100 USDC withdrawal -> holds funds in withdrawal_hold
    const wd = await IntentService.initiateOffRamp({
      userId,
      idempotencyKey: "idem_saga_wd_001",
      amountUsdc: 100_000000n,
      destinationVpa: "aarav@okicici",
      chaosMode: "PAYOUT_FAIL",
    });
    const intentId = (wd.intent as any).id;

    const held = await LedgerService.getUserBalances(mockDb as any, userId);
    expect(held.availableUsdc).toBe(325_000000n);
    expect(held.withdrawalHoldUsdc).toBe(100_000000n);

    // Duplicate idempotencyKey returns duplicate=true with zero second hold
    const wdDup = await IntentService.initiateOffRamp({
      userId,
      idempotencyKey: "idem_saga_wd_001",
      amountUsdc: 100_000000n,
      destinationVpa: "aarav@okicici",
    });
    expect(wdDup.duplicate).toBe(true);
    expect((await LedgerService.getUserBalances(mockDb as any, userId)).withdrawalHoldUsdc).toBe(
      100_000000n
    );

    // 2. Bank rejects payout -> PAYOUT_FAILED webhook marks COMPENSATING & queues REFUND_WITHDRAWAL
    await IntentService.handleVerifiedWebhook({
      provider: "sandbox",
      externalEventId: "evt_payout_fail_001",
      eventType: "PAYOUT_FAILED",
      providerRef: "sbx_pay_001",
      intentId,
      failureReason: "NPCI U30 bank down",
      rawPayload: {},
    });

    expect((await mockDb.paymentIntent.findUnique({ where: { id: intentId } })).status).toBe(
      "COMPENSATING"
    );
    expect(
      await mockDb.opsException.count({
        where: { intentId, category: "PAYOUT_REVERSED_AUTO_HEALED" },
      })
    ).toBe(1);

    // 3. Process REFUND_WITHDRAWAL outbox event -> returns 100 USDC from hold to available
    const refundEvt = await mockDb.outboxEvent.findFirst({
      where: { eventType: "REFUND_WITHDRAWAL", intentId },
    });
    const worker = new OutboxWorker();
    await (worker as any).processEvent(refundEvt.id);

    const after = await LedgerService.getUserBalances(mockDb as any, userId);
    expect(after.availableUsdc).toBe(425_000000n);
    expect(after.withdrawalHoldUsdc).toBe(0n);
    expect((await mockDb.paymentIntent.findUnique({ where: { id: intentId } })).status).toBe(
      "REFUNDED"
    );
    expect((await mockDb.outboxEvent.findUnique({ where: { id: refundEvt.id } })).status).toBe(
      "DONE"
    );
    expect(
      await mockDb.intentTimelineEvent.count({ where: { intentId, stage: "SAGA_REFUNDED" } })
    ).toBe(1);
  });

  it("settles OnRamp end-to-end (BANK_SETTLED -> DISPENSE_USDC) with balanced net + fee", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { IntentService } = await import("../src/modules/intents/IntentService");
    const { OutboxWorker } = await import("../src/modules/worker/OutboxWorker");

    const sbx = await AuthService.launchFounderSandbox();
    const userId = sbx.user.id;
    const init = await IntentService.initiateOnRamp({
      userId,
      idempotencyKey: "idem_onramp_e2e_001",
      amountInrPaisa: 8450_00n, // 100 USDC gross @ 84.5
    });
    const intentId = (init.intent as any).id;
    const feeUsdc = BigInt((init.intent as any).feeUsdc);
    const netUsdc = BigInt((init.intent as any).cryptoAmountUsdc);
    expect(netUsdc + feeUsdc).toBe(100_000000n);

    await IntentService.handleVerifiedWebhook({
      provider: "sandbox",
      externalEventId: "evt_onramp_ok_001",
      eventType: "BANK_SETTLED",
      providerRef: (init.intent as any).providerRef,
      intentId,
      utrRef: "UTR11223344",
      rawPayload: {},
    });

    const mid = await LedgerService.getUserBalances(mockDb as any, userId);
    expect(mid.pendingUsdc).toBe(netUsdc);
    expect(mid.availableUsdc).toBe(425_000000n);

    const dispenseEvt = await mockDb.outboxEvent.findFirst({
      where: { eventType: "DISPENSE_USDC", intentId },
    });
    await (new OutboxWorker() as any).processEvent(dispenseEvt.id);

    const done = await LedgerService.getUserBalances(mockDb as any, userId);
    expect(done.pendingUsdc).toBe(0n);
    expect(done.availableUsdc).toBe(425_000000n + netUsdc);
    expect((await mockDb.paymentIntent.findUnique({ where: { id: intentId } })).status).toBe(
      "SETTLED"
    );
    const feeAcc = await mockDb.ledgerAccount.findUnique({ where: { code: "system:fees:usdc" } });
    expect(feeAcc.cachedBalance).toBe(feeUsdc);
  });

  it("handles NAME_MISMATCH by freezing intent in NEEDS_REVIEW with zero credit", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { IntentService } = await import("../src/modules/intents/IntentService");

    const sbx = await AuthService.launchFounderSandbox();
    const init = await IntentService.initiateOnRamp({
      userId: sbx.user.id,
      idempotencyKey: "idem_mismatch_001",
      amountInrPaisa: 1000_00n,
    });
    const intentId = (init.intent as any).id;

    await IntentService.handleVerifiedWebhook({
      provider: "sandbox",
      externalEventId: "evt_mismatch_001",
      eventType: "NAME_MISMATCH",
      providerRef: (init.intent as any).providerRef,
      intentId,
      failureReason: "Bank account holder differs",
      rawPayload: {},
    });

    expect((await mockDb.paymentIntent.findUnique({ where: { id: intentId } })).status).toBe(
      "NEEDS_REVIEW"
    );
    expect(
      await mockDb.opsException.count({ where: { intentId, category: "NAME_MISMATCH" } })
    ).toBe(1);
    const bal = await LedgerService.getUserBalances(mockDb as any, sbx.user.id);
    expect(bal.pendingUsdc).toBe(0n);
    expect(bal.availableUsdc).toBe(425_000000n);
  });

  it("enforces circuit breakers on onramp and offramp initiation", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { IntentService, CIRCUIT_BREAKER_KEY } = await import(
      "../src/modules/intents/IntentService"
    );

    const sbx = await AuthService.launchFounderSandbox();
    await mockDb.systemConfig.upsert({
      where: { key: CIRCUIT_BREAKER_KEY },
      create: {
        key: CIRCUIT_BREAKER_KEY,
        value: {
          onrampPaused: true,
          offrampPaused: true,
          sponsorshipPaused: false,
          invoicesPaused: false,
        },
      },
      update: {},
    });

    await expect(
      IntentService.initiateOnRamp({
        userId: sbx.user.id,
        idempotencyKey: "idem_paused_onramp",
        amountInrPaisa: 100_00n,
      })
    ).rejects.toMatchObject({ statusCode: 503 });

    await expect(
      IntentService.initiateOffRamp({
        userId: sbx.user.id,
        idempotencyKey: "idem_paused_offramp",
        amountUsdc: 10_000000n,
        destinationVpa: "user@okicici",
      })
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it("enforces AI Agent session-key caps (per-tx, daily cap, rolling 24h reset, revoked, expired)", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { IntentService } = await import("../src/modules/intents/IntentService");

    const sbx = await AuthService.launchFounderSandbox();
    const agent = await mockDb.aIAgent.findFirst({ where: { userId: sbx.user.id } });
    // Seeded agent: maxPerTx=25 USDC, dailyCap=60 USDC, spentToday=12 USDC

    // 1. Per-tx cap exceeded ($30 > $25) -> blocked, zero debit
    const overTx = await IntentService.runAgentSpendSimulation({
      userId: sbx.user.id,
      agentId: agent.id,
      amountUsdc: 30_000000n,
      vendor: "Evil GPU Corp",
      idempotencyKey: "idem_ag_over_tx",
    });
    expect(overTx.blocked).toBe(true);
    expect((overTx.intent as any).status).toBe("FAILED");
    expect(
      await mockDb.ledgerAccount.findUnique({ where: { code: userAccountCode(sbx.user.id, "available") } })
    ).toMatchObject({ cachedBalance: 425_000000n });

    // 2. Daily cap exceeded (12 + 25 + 25 = 62 > 60) after one allowed $25 spend queued to OutboxWorker
    const ok1 = await IntentService.runAgentSpendSimulation({
      userId: sbx.user.id,
      agentId: agent.id,
      amountUsdc: 25_000000n,
      vendor: "OpenRouter",
      idempotencyKey: "idem_ag_ok_1",
    });
    expect(ok1.blocked).toBe(false);
    expect(ok1.queued).toBe(true);
    expect((ok1.intent as any).status).toBe("ONCHAIN_PENDING");

    // Duplicate idempotencyKey returns duplicate=true with zero second debit
    const ok1Dup = await IntentService.runAgentSpendSimulation({
      userId: sbx.user.id,
      agentId: agent.id,
      amountUsdc: 25_000000n,
      vendor: "OpenRouter",
      idempotencyKey: "idem_ag_ok_1",
    });
    expect(ok1Dup.duplicate).toBe(true);
    expect(ok1Dup.queued).toBe(true);

    // Process queued AGENT_SPEND outbox event -> transitions ONCHAIN_PENDING -> SETTLED with computeGasInrPaisa
    const { OutboxWorker } = await import("../src/modules/worker/OutboxWorker");
    const { computeGasInrPaisa } = await import("../src/utils/money");
    const { getEnv } = await import("../src/config/env");
    const agentEvt = await mockDb.outboxEvent.findFirst({
      where: { eventType: "AGENT_SPEND", intentId: (ok1.intent as any).id },
    });
    expect(agentEvt).toBeTruthy();
    await (new OutboxWorker() as any).processEvent(agentEvt.id);
    const settledOk1 = await mockDb.paymentIntent.findUnique({ where: { id: (ok1.intent as any).id } });
    expect(settledOk1.status).toBe("SETTLED");
    expect(settledOk1.gasPaidInrPaisa).toBe(
      computeGasInrPaisa(180_000_000_000_000n, getEnv().DEFAULT_INR_PER_ETH)
    );

    const overDaily = await IntentService.runAgentSpendSimulation({
      userId: sbx.user.id,
      agentId: agent.id,
      amountUsdc: 25_000000n,
      vendor: "OpenRouter",
      idempotencyKey: "idem_ag_over_daily",
    });
    expect(overDaily.blocked).toBe(true);
    expect(overDaily.reason).toMatch(/SessionDailyCapExceeded/);

    // 3. Rolling 24h window reset permits fresh $25 spend
    await mockDb.aIAgent.update({
      where: { id: agent.id },
      data: { windowResetAt: new Date(Date.now() - 1000) },
    });
    const afterReset = await IntentService.runAgentSpendSimulation({
      userId: sbx.user.id,
      agentId: agent.id,
      amountUsdc: 25_000000n,
      vendor: "OpenRouter",
      idempotencyKey: "idem_ag_after_reset",
    });
    expect(afterReset.blocked).toBe(false);
    expect(afterReset.queued).toBe(true);

    // 4. Expired session key -> 403
    await mockDb.aIAgent.update({
      where: { id: agent.id },
      data: { validUntil: new Date(Date.now() - 1000) },
    });
    await expect(
      IntentService.runAgentSpendSimulation({
        userId: sbx.user.id,
        agentId: agent.id,
        amountUsdc: 1_000000n,
        vendor: "OpenRouter",
        idempotencyKey: "idem_ag_expired",
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // 5. Revoked session key -> 403
    await mockDb.aIAgent.update({
      where: { id: agent.id },
      data: { active: false, validUntil: new Date(Date.now() + 86400_000) },
    });
    await expect(
      IntentService.runAgentSpendSimulation({
        userId: sbx.user.id,
        agentId: agent.id,
        amountUsdc: 1_000000n,
        vendor: "OpenRouter",
        idempotencyKey: "idem_ag_revoked",
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("handles P2P transfers atomically and blocks self-transfer", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { IntentService } = await import("../src/modules/intents/IntentService");

    const sbx = await AuthService.launchFounderSandbox();
    const elenaId = sbx.personas.find((p) => p.key === "client")!.userId;
    const elena = await mockDb.user.findUnique({ where: { id: elenaId } });

    await expect(
      IntentService.initiateP2PTransfer({
        senderUserId: sbx.user.id,
        idempotencyKey: "idem_p2p_self",
        recipientIdentifier: sbx.user.handle,
        amountUsdc: 10_000000n,
      })
    ).rejects.toThrow(/own account/);

    const tx = await IntentService.initiateP2PTransfer({
      senderUserId: sbx.user.id,
      idempotencyKey: "idem_p2p_ok_1",
      recipientIdentifier: `@${elena.handle}`,
      amountUsdc: 25_000000n,
      note: "Coffee split",
    });
    expect(tx.duplicate).toBe(false);

    expect((await LedgerService.getUserBalances(mockDb as any, sbx.user.id)).availableUsdc).toBe(
      400_000000n
    );
    expect((await LedgerService.getUserBalances(mockDb as any, elenaId)).availableUsdc).toBe(
      1225_000000n
    );
  });
});
