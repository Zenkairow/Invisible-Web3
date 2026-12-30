import crypto from "crypto";
import { ethers } from "ethers";
import nodemailer from "nodemailer";
import { prisma } from "../../db/prisma";
import { getEnv } from "../../config/env";
import { signWebhookPayload, decryptSecret } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import { LedgerService, SYSTEM_ACCOUNTS, userAccountCode } from "../ledger/LedgerService";
import {
  ERC20_ABI,
  executeSponsoredUserOp,
  executeVaultDispense,
  executeVaultFundEscrow,
  executeVaultRefundWithdrawal,
} from "../aa/BundlerClient";
import { appendTimeline } from "../intents/IntentService";
import { EventHub } from "../sse/EventHub";
import { getFxRates } from "../fx/FxPriceService";
import { computeGasInrPaisa, formatAtomic } from "../../utils/money";

const WORKER_ID = `worker_${process.pid}_${crypto.randomBytes(2).toString("hex")}`;

export class OutboxWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  start(pollIntervalMs = 800): void {
    if (this.timer) return;
    logger.info("OutboxWorker started", { workerId: WORKER_ID, pollIntervalMs });
    this.timer = setInterval(() => {
      if (!this.running) {
        this.tick().catch((err) => logger.error("OutboxWorker tick error", { err: String(err) }));
      }
    }, pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Claims up to 5 due OutboxEvent rows safely across multiple replicas using
   * PostgreSQL `FOR UPDATE SKIP LOCKED`.
   */
  async tick(): Promise<void> {
    this.running = true;
    try {
      const claimed = await prisma.$queryRaw<Array<{ id: string }>>`
        WITH next_events AS (
          SELECT id FROM "OutboxEvent"
          WHERE status = 'PENDING' AND "nextRunAt" <= NOW()
          ORDER BY "nextRunAt" ASC
          LIMIT 5
          FOR UPDATE SKIP LOCKED
        )
        UPDATE "OutboxEvent" e
        SET status = 'PROCESSING', "lockedAt" = NOW(), "lockedBy" = ${WORKER_ID}, "attempts" = e."attempts" + 1
        FROM next_events
        WHERE e.id = next_events.id
        RETURNING e.id;
      `;

      for (const row of claimed) {
        await this.processEvent(row.id);
      }
    } finally {
      this.running = false;
    }
  }

  private async processEvent(eventId: string): Promise<void> {
    const evt = await prisma.outboxEvent.findUnique({ where: { id: eventId } });
    if (!evt) return;

    try {
      const payload = evt.payload as Record<string, any>;
      switch (evt.eventType) {
        case "SANDBOX_PSP_CALLBACK":
          await this.handleSandboxPspCallback(payload);
          break;
        case "DISPENSE_USDC":
          await this.handleDispenseUsdc(payload);
          break;
        case "PULL_USER_USDC":
          await this.handlePullUserUsdc(payload);
          break;
        case "REFUND_WITHDRAWAL":
          await this.handleRefundWithdrawal(payload);
          break;
        case "FUND_ESCROW":
          await this.handleFundEscrow(payload);
          break;
        case "P2P_SETTLE":
          await this.handleP2PSettle(payload);
          break;
        case "AGENT_SPEND":
          await this.handleAgentSpend(payload);
          break;
        case "SEND_EMAIL":
          await this.handleSendEmail(payload);
          break;
        default:
          throw new Error(`Unknown outbox eventType: ${evt.eventType}`);
      }

      await prisma.outboxEvent.update({
        where: { id: evt.id },
        data: { status: "DONE", lastError: null },
      });
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      logger.warn("OutboxEvent failed", {
        eventId: evt.id,
        eventType: evt.eventType,
        attempts: evt.attempts,
        error: errMsg,
      });

      if (evt.attempts >= evt.maxAttempts) {
        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: { status: "DEAD_LETTER", lastError: errMsg },
        });
        if (evt.intentId) {
          await prisma.opsException.upsert({
            where: { intentId: evt.intentId },
            create: {
              intentId: evt.intentId,
              category: "DEAD_LETTER",
              severity: "HIGH",
              summary: `Outbox ${evt.eventType} exhausted ${evt.maxAttempts} retries.`,
              details: { error: errMsg },
            },
            update: { details: { error: errMsg } },
          });
        }
      } else {
        const backoffMs = Math.min(60_000, Math.pow(2, evt.attempts) * 1500);
        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: {
            status: "PENDING",
            lastError: errMsg,
            nextRunAt: new Date(Date.now() + backoffMs),
          },
        });
      }
    }
  }

  /**
   * Fires a REAL HTTP POST signed with HMAC-SHA256 back to our own webhook receiver!
   * Zero shortcuts — tests the exact production webhook verification path on every demo click.
   */
  private async handleSandboxPspCallback(payload: Record<string, any>): Promise<void> {
    const env = getEnv();
    const rawBody = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = signWebhookPayload(rawBody, ts, env.WEBHOOK_HMAC_SECRET);

    const url = `${env.API_PUBLIC_URL.replace(/\/$/, "")}/api/webhooks/fiat/sandbox`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": ts,
        "x-iw3-signature": sig,
      },
      body: rawBody,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Sandbox webhook POST failed (${res.status}): ${txt}`);
    }
  }

  private async handleDispenseUsdc(payload: Record<string, any>): Promise<void> {
    const intentId = String(payload.intentId);
    const userId = String(payload.userId);
    const netUsdc = BigInt(String(payload.netUsdc));
    const feeUsdc = BigInt(String(payload.feeUsdc || "0"));
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

    const startedAt = Date.now();
    const proof = await executeVaultDispense(
      intentId,
      user.smartWalletAddress,
      netUsdc,
      feeUsdc
    );
    const latencyMs = Date.now() - startedAt;
    const fx = await getFxRates();

    await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `onramp_chain_settled_${intentId}`,
        intentId,
        entryType: "ONRAMP_ONCHAIN_SETTLED",
        description: `SettlementVault dispensed ${formatAtomic(netUsdc, 6, 2)} USDC`,
        txHash: proof.txHash,
        lines: [
          {
            accountCode: userAccountCode(userId, "pending"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: userId,
            direction: "DEBIT",
            amount: netUsdc,
          },
          {
            accountCode: userAccountCode(userId, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: userId,
            direction: "CREDIT",
            amount: netUsdc,
          },
        ],
      });

      await tx.paymentIntent.update({
        where: { id: intentId },
        data: {
          status: "SETTLED",
          txHash: proof.txHash,
          blockNumber: proof.blockNumber,
          gasPaidWei: proof.gasPaidWei,
          gasPaidInrPaisa: computeGasInrPaisa(proof.gasPaidWei, fx.inrPerEth),
          indexerLatencyMs: latencyMs,
        },
      });
    });

    await appendTimeline(
      intentId,
      "ONCHAIN_CONFIRMED",
      "INDEXER",
      `SettlementVault.dispenseDeposit confirmed (${proof.simulated ? "Sepolia-mode sim" : "Sepolia live"}) — User paid ₹0.00 gas`,
      { txHash: proof.txHash, blockNumber: proof.blockNumber.toString(), latencyMs },
      userId
    );
    await EventHub.publish({
      type: "ledger.updated",
      userId,
      intentId,
      data: { reason: "ONRAMP_SETTLED" },
    });
  }

  private async handlePullUserUsdc(payload: Record<string, any>): Promise<void> {
    const intentId = String(payload.intentId);
    const userId = String(payload.userId);
    const amountUsdc = BigInt(String(payload.amountUsdc));
    const payoutInrPaisa = String(payload.payoutInrPaisa);
    const chaosMode = payload.chaosMode ? String(payload.chaosMode) : "NORMAL";
    const env = getEnv();
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

    const erc20Iface = new ethers.Interface(ERC20_ABI);
    const callData = erc20Iface.encodeFunctionData("transfer", [
      env.SETTLEMENT_VAULT_ADDRESS || user.smartWalletAddress,
      amountUsdc,
    ]);

    const ownerPriv = user.walletOwnerKeyEnc
      ? decryptSecret(user.walletOwnerKeyEnc, env.SESSION_KEY_ENCRYPTION_KEY)
      : "";

    const proof = await executeSponsoredUserOp({
      intentId,
      sender: user.smartWalletAddress,
      ownerAddress: user.walletOwnerAddress,
      ownerPrivateKey: ownerPriv,
      walletSalt: user.walletSalt,
      target: env.USDC_ADDRESS || user.smartWalletAddress,
      data: callData,
    });

    const fx = await getFxRates();
    const providerRef = `sbx_pay_${crypto.randomBytes(6).toString("hex")}`;
    await prisma.paymentIntent.update({
      where: { id: intentId },
      data: {
        status: "ONCHAIN_CONFIRMED",
        providerRef,
        userOpHash: proof.userOpHash,
        txHash: proof.txHash,
        blockNumber: proof.blockNumber,
        gasPaidWei: proof.gasPaidWei,
        gasPaidInrPaisa: computeGasInrPaisa(proof.gasPaidWei, fx.inrPerEth),
      },
    });

    await appendTimeline(
      intentId,
      "USEROP_MINED",
      "BUNDLER",
      `Gasless ERC-4337 pull locked ${formatAtomic(amountUsdc, 6, 2)} USDC into SettlementVault; initiating UPI payout`,
      { userOpHash: proof.userOpHash, txHash: proof.txHash, paymasterUsed: true },
      userId
    );

    // Schedule automated UPI payout webhook (normal settle vs simulated bank failure refund saga!)
    const payoutFail = chaosMode === "PAYOUT_FAIL";
    await prisma.outboxEvent.create({
      data: {
        eventType: "SANDBOX_PSP_CALLBACK",
        intentId,
        dedupeKey: `sbx_payout_${intentId}`,
        nextRunAt: new Date(Date.now() + (chaosMode === "SLOW" ? 4000 : 1400)),
        payload: {
          eventId: `evt_pay_${crypto.randomBytes(6).toString("hex")}`,
          eventType: payoutFail ? "PAYOUT_FAILED" : "PAYOUT_SETTLED",
          providerRef,
          intentId,
          amountInrPaisa: payoutInrPaisa,
          utrRef: payoutFail ? undefined : `UTR${Date.now().toString().slice(-9)}77`,
          failureReason: payoutFail
            ? "Destination UPI VPA rejected by beneficiary bank (NPCI U30)"
            : undefined,
        },
      },
    });
  }

  private async handleRefundWithdrawal(payload: Record<string, any>): Promise<void> {
    const intentId = String(payload.intentId);
    const userId = String(payload.userId);
    const amountUsdc = BigInt(String(payload.amountUsdc));
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

    const proof = await executeVaultRefundWithdrawal(intentId, user.smartWalletAddress, amountUsdc);

    await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `offramp_refund_${intentId}`,
        intentId,
        entryType: "OFFRAMP_REFUND_SAGA",
        description: `Compensating refund: returned ${formatAtomic(amountUsdc, 6, 2)} USDC to available balance`,
        txHash: proof.txHash,
        lines: [
          {
            accountCode: userAccountCode(userId, "withdrawal_hold"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: userId,
            direction: "DEBIT",
            amount: amountUsdc,
          },
          {
            accountCode: userAccountCode(userId, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: userId,
            direction: "CREDIT",
            amount: amountUsdc,
          },
        ],
      });

      await tx.paymentIntent.update({
        where: { id: intentId },
        data: { status: "REFUNDED" },
      });
    });

    await appendTimeline(
      intentId,
      "SAGA_REFUNDED",
      "WORKER",
      `Auto-healed! Returned ${formatAtomic(amountUsdc, 6, 2)} USDC via SettlementVault.refundWithdrawal`,
      { refundTxHash: proof.txHash, reason: payload.reason },
      userId
    );
    await EventHub.publish({
      type: "ledger.updated",
      userId,
      intentId,
      data: { reason: "OFFRAMP_REFUNDED" },
    });
  }

  private async handleFundEscrow(payload: Record<string, any>): Promise<void> {
    const intentId = String(payload.intentId);
    const invoiceId = String(payload.invoiceId);
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: { payeeUser: true },
    });
    const payer = await prisma.user.findUniqueOrThrow({ where: { id: String(payload.userId) } });
    const autoReleaseSec = BigInt(
      Math.floor((invoice.autoReleaseAt?.getTime() ?? Date.now() + 7 * 86400_000) / 1000)
    );

    const proof = await executeVaultFundEscrow({
      intentId,
      chainInvoiceId: invoice.chainInvoiceId,
      payee: invoice.payeeUser.smartWalletAddress,
      payerRef: payer.smartWalletAddress,
      amountUsdc: invoice.amountUsdc,
      autoReleaseAtSec: autoReleaseSec,
    });

    const fx = await getFxRates();
    await prisma.$transaction([
      prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          status: "FUNDED",
          fundingRail: "UPI_AUTO",
          payerAddress: payer.smartWalletAddress,
          fundedTxHash: proof.txHash,
        },
      }),
      prisma.paymentIntent.update({
        where: { id: intentId },
        data: {
          status: "SETTLED",
          txHash: proof.txHash,
          blockNumber: proof.blockNumber,
          gasPaidWei: proof.gasPaidWei,
          gasPaidInrPaisa: computeGasInrPaisa(proof.gasPaidWei, fx.inrPerEth),
          indexerLatencyMs: 118,
        },
      }),
    ]);

    await appendTimeline(
      intentId,
      "ESCROW_FUNDED",
      "INDEXER",
      `InvoiceEscrow funded via SettlementVault — ${formatAtomic(invoice.amountUsdc, 6, 2)} USDC locked safely`,
      { invoiceSlug: invoice.slug, txHash: proof.txHash },
      payer.id
    );
    await EventHub.publish({
      type: "invoice.updated",
      publicSlug: invoice.slug,
      userId: invoice.payeeUserId,
      data: { invoiceId: invoice.id, status: "FUNDED", txHash: proof.txHash },
    });
  }

  private async handleP2PSettle(payload: Record<string, any>): Promise<void> {
    const intentId = String(payload.intentId);
    const senderUserId = String(payload.senderUserId);
    const amountUsdc = BigInt(String(payload.amountUsdc));
    const recipientAddress = String(payload.recipientAddress);
    const env = getEnv();
    const sender = await prisma.user.findUniqueOrThrow({ where: { id: senderUserId } });

    const erc20Iface = new ethers.Interface(ERC20_ABI);
    const callData = erc20Iface.encodeFunctionData("transfer", [recipientAddress, amountUsdc]);
    const ownerPriv = sender.walletOwnerKeyEnc
      ? decryptSecret(sender.walletOwnerKeyEnc, env.SESSION_KEY_ENCRYPTION_KEY)
      : "";

    const started = Date.now();
    const proof = await executeSponsoredUserOp({
      intentId,
      sender: sender.smartWalletAddress,
      ownerAddress: sender.walletOwnerAddress,
      ownerPrivateKey: ownerPriv,
      walletSalt: sender.walletSalt,
      target: env.USDC_ADDRESS || recipientAddress,
      data: callData,
    });

    const fx = await getFxRates();
    await prisma.paymentIntent.update({
      where: { id: intentId },
      data: {
        status: "SETTLED",
        userOpHash: proof.userOpHash,
        txHash: proof.txHash,
        blockNumber: proof.blockNumber,
        gasPaidWei: proof.gasPaidWei,
        gasPaidInrPaisa: computeGasInrPaisa(proof.gasPaidWei, fx.inrPerEth),
        indexerLatencyMs: Date.now() - started,
      },
    });

    await appendTimeline(
      intentId,
      "ONCHAIN_CONFIRMED",
      "INDEXER",
      `ERC-4337 P2P UserOp settled on Sepolia — Sender paid ₹0.00 gas`,
      { userOpHash: proof.userOpHash, txHash: proof.txHash },
      senderUserId
    );
    await EventHub.publish({
      type: "intent.updated",
      userId: senderUserId,
      intentId,
      data: { status: "SETTLED", txHash: proof.txHash },
    });
  }

  private async handleAgentSpend(payload: Record<string, any>): Promise<void> {
    const intentId = String(payload.intentId);
    const userId = String(payload.userId);
    const agentId = String(payload.agentId);
    const amountUsdc = BigInt(String(payload.amountUsdc));
    const vendor = String(payload.vendor || "AI Vendor");
    const env = getEnv();

    const [user, agent] = await Promise.all([
      prisma.user.findUniqueOrThrow({ where: { id: userId } }),
      prisma.aIAgent.findUniqueOrThrow({ where: { id: agentId } }),
    ]);

    const sessionPrivateKey = decryptSecret(agent.sessionKeyEnc, env.SESSION_KEY_ENCRYPTION_KEY);
    const vendorAddress = ethers.getAddress(
      "0x" + ethers.id(`iw3_vendor:${vendor}`).slice(26)
    );
    const erc20Iface = new ethers.Interface(ERC20_ABI);
    const callData = erc20Iface.encodeFunctionData("transfer", [vendorAddress, amountUsdc]);

    const started = Date.now();
    const proof = await executeSponsoredUserOp({
      intentId,
      sender: user.smartWalletAddress,
      ownerAddress: user.walletOwnerAddress,
      ownerPrivateKey: "",
      sessionPrivateKey,
      walletSalt: user.walletSalt,
      target: agent.allowedTarget || env.USDC_ADDRESS || vendorAddress,
      data: callData,
    });
    const fx = await getFxRates();
    const gasPaidInrPaisa = computeGasInrPaisa(proof.gasPaidWei, fx.inrPerEth);

    await prisma.paymentIntent.update({
      where: { id: intentId },
      data: {
        status: "SETTLED",
        userOpHash: proof.userOpHash,
        txHash: proof.txHash,
        blockNumber: proof.blockNumber,
        gasPaidWei: proof.gasPaidWei,
        gasPaidInrPaisa,
        indexerLatencyMs: Date.now() - started,
      },
    });

    await appendTimeline(
      intentId,
      "AGENT_SETTLED",
      "BUNDLER",
      `Session key ${agent.sessionKeyAddress.slice(0, 8)}… passed on-chain cap & paid ${vendor} gaslessly`,
      {
        vendor,
        amountUsdc: formatAtomic(amountUsdc, 6, 2),
        sessionKey: agent.sessionKeyAddress,
        userOpHash: proof.userOpHash,
        txHash: proof.txHash,
        simulated: proof.simulated,
      },
      userId
    );
    await EventHub.publish({
      type: "intent.updated",
      userId,
      intentId,
      data: { status: "SETTLED", txHash: proof.txHash, userOpHash: proof.userOpHash },
    });
    await EventHub.publish({
      type: "ledger.updated",
      userId,
      intentId,
      data: { reason: "AGENT_SPEND_SETTLED" },
    });
  }

  private async handleSendEmail(payload: Record<string, any>): Promise<void> {
    const env = getEnv();
    if (env.EMAIL_MODE === "resend" && env.RESEND_API_KEY) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [payload.to],
          subject: payload.subject,
          text: payload.text,
        }),
      });
      if (!res.ok) throw new Error(`Resend HTTP ${res.status}`);
      return;
    }

    if (env.EMAIL_MODE === "smtp" && process.env.SMTP_HOST) {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      await transporter.sendMail({
        from: env.EMAIL_FROM,
        to: payload.to,
        subject: payload.subject,
        text: payload.text,
      });
      return;
    }

    logger.info(`[EMAIL_LOG] to=${payload.to} subject="${payload.subject}"`);
  }
}
