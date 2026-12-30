import argon2 from "argon2";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { ethers } from "ethers";
import { prisma } from "../../db/prisma";
import { getEnv } from "../../config/env";
import { encryptSecret, hashOtp, safeEqualHex, sha256Hex } from "../../utils/crypto";
import { computeSmartWalletAddress, signCredentialMintPermit } from "../aa/BundlerClient";
import { LedgerService, SYSTEM_ACCOUNTS, signedDelta, userAccountCode } from "../ledger/LedgerService";
import { computeFeeBps, computeGasInrPaisa, parseDecimalToAtomic } from "../../utils/money";
import { logger } from "../../utils/logger";

const ACCESS_TTL = "15m";
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000;

export interface AuthTokenBundle {
  accessToken: string;
  refreshToken: string;
}

export class AuthService {
  static signAccessToken(user: { id: string; role: string; isSandbox: boolean; sandboxWorkspaceId?: string | null }): string {
    return jwt.sign(
      {
        sub: user.id,
        role: user.role,
        isSandbox: user.isSandbox,
        ws: user.sandboxWorkspaceId ?? undefined,
      },
      getEnv().JWT_ACCESS_SECRET,
      { expiresIn: ACCESS_TTL }
    );
  }

  static async createSession(
    user: { id: string; role: string; isSandbox: boolean; sandboxWorkspaceId?: string | null },
    meta?: { userAgent?: string; ipAddress?: string }
  ): Promise<AuthTokenBundle> {
    const refreshToken = crypto.randomBytes(40).toString("base64url");
    await prisma.refreshSession.create({
      data: {
        userId: user.id,
        tokenHash: sha256Hex(refreshToken),
        userAgent: meta?.userAgent,
        ipAddress: meta?.ipAddress,
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      },
    });
    return {
      accessToken: this.signAccessToken(user),
      refreshToken,
    };
  }

  static async rotateRefreshToken(rawToken: string, meta?: { userAgent?: string; ipAddress?: string }) {
    const tokenHash = sha256Hex(rawToken);
    const session = await prisma.refreshSession.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!session || session.revokedAt || session.expiresAt < new Date()) {
      throw new Error("Invalid or expired refresh session");
    }
    await prisma.refreshSession.update({
      where: { id: session.id },
      data: { revokedAt: new Date() },
    });
    const tokens = await this.createSession(session.user, meta);
    return { user: sanitizeUser(session.user), tokens };
  }

  static async revokeRefreshToken(rawToken?: string) {
    if (!rawToken) return;
    await prisma.refreshSession.updateMany({
      where: { tokenHash: sha256Hex(rawToken), revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  static async createUserWithSmartWallet(params: {
    email: string;
    fullName: string;
    handle: string;
    password?: string;
    phone?: string;
    upiVpa?: string;
    role?: "USER" | "OPS_ADMIN";
    isSandbox?: boolean;
    sandboxWorkspaceId?: string;
    sandboxExpiresAt?: Date;
    isEmailVerified?: boolean;
  }) {
    const ownerWallet = ethers.Wallet.createRandom();
    const walletSalt = ethers.id(`${params.email}:${crypto.randomUUID()}`);
    const smartWalletAddress = await computeSmartWalletAddress(ownerWallet.address, walletSalt);
    const passwordHash = params.password ? await argon2.hash(params.password) : null;
    const ownerKeyEnc = encryptSecret(
      ownerWallet.privateKey,
      getEnv().SESSION_KEY_ENCRYPTION_KEY
    );

    const user = await prisma.user.create({
      data: {
        email: params.email.toLowerCase(),
        phone: params.phone,
        fullName: params.fullName,
        handle: params.handle.toLowerCase(),
        upiVpa: params.upiVpa,
        passwordHash,
        role: params.role ?? "USER",
        isSandbox: params.isSandbox ?? false,
        sandboxWorkspaceId: params.sandboxWorkspaceId,
        sandboxExpiresAt: params.sandboxExpiresAt,
        isEmailVerified: params.isEmailVerified ?? false,
        smartWalletAddress,
        walletOwnerAddress: ownerWallet.address,
        walletOwnerKeyEnc: ownerKeyEnc,
        walletSalt,
      },
    });

    await LedgerService.ensureAccount(prisma, {
      code: userAccountCode(user.id, "available"),
      accountType: "LIABILITY",
      currency: "USDC",
      ownerUserId: user.id,
      allowNegative: false,
    });

    return user;
  }

  static async requestOtp(target: string, purpose: "SIGNUP" | "LOGIN" | "RESET") {
    const normalized = target.trim().toLowerCase();
    // Expire previous unused challenges
    await prisma.otpChallenge.updateMany({
      where: { target: normalized, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });

    const code = crypto.randomInt(100000, 999999).toString();
    const codeHash = hashOtp(code, getEnv().OTP_PEPPER);
    await prisma.otpChallenge.create({
      data: {
        target: normalized,
        codeHash,
        purpose,
        expiresAt: new Date(Date.now() + OTP_TTL_MS),
      },
    });

    // Queue non-blocking email delivery via Outbox (Resend HTTP API / SMTP / log)
    await prisma.outboxEvent.create({
      data: {
        eventType: "SEND_EMAIL",
        dedupeKey: `otp_${normalized}_${purpose}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
        payload: {
          to: normalized,
          subject: `Your Invisible Web3 verification code: ${code}`,
          text: `Your 6-digit verification code is ${code}. It expires in 5 minutes.`,
          purpose,
        },
      },
    });

    if (getEnv().NODE_ENV !== "production" && getEnv().EMAIL_MODE === "log") {
      logger.info(`[DEV EMAIL LOG] OTP for ${normalized} (${purpose}): ${code}`);
    }
    return { sent: true, expiresInSeconds: 300 };
  }

  /**
   * Strict OTP verification — ZERO hardcoded bypass codes!
   */
  static async verifyOtp(target: string, code: string, purpose: "SIGNUP" | "LOGIN" | "RESET") {
    const normalized = target.trim().toLowerCase();
    const challenge = await prisma.otpChallenge.findFirst({
      where: { target: normalized, purpose, consumedAt: null },
      orderBy: { createdAt: "desc" },
    });
    if (!challenge) throw new Error("No active verification code found. Please request a new code.");
    if (challenge.expiresAt < new Date()) {
      throw new Error("Verification code expired. Please request a new code.");
    }
    if (challenge.attempts >= challenge.maxAttempts) {
      throw new Error("Too many invalid attempts. Please request a new code.");
    }

    const expected = hashOtp(code.trim(), getEnv().OTP_PEPPER);
    if (!safeEqualHex(expected, challenge.codeHash)) {
      await prisma.otpChallenge.update({
        where: { id: challenge.id },
        data: { attempts: { increment: 1 } },
      });
      throw new Error("Invalid verification code.");
    }

    await prisma.otpChallenge.update({
      where: { id: challenge.id },
      data: { consumedAt: new Date() },
    });
    return true;
  }

  static async signup(input: { email: string; password: string; fullName: string }) {
    const email = input.email.trim().toLowerCase();
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing?.isEmailVerified) {
      throw new Error("An account with this email already exists.");
    }

    if (existing) {
      const passwordHash = await argon2.hash(input.password);
      await prisma.user.update({
        where: { id: existing.id },
        data: { passwordHash, fullName: input.fullName },
      });
    } else {
      const baseHandle = email.split("@")[0].replace(/[^a-z0-9]/g, "").slice(0, 14) || "user";
      const handle = `${baseHandle}.${crypto.randomBytes(2).toString("hex")}.iw3`;
      await this.createUserWithSmartWallet({
        email,
        fullName: input.fullName,
        handle,
        password: input.password,
        isEmailVerified: false,
      });
    }

    return this.requestOtp(email, "SIGNUP");
  }

  static async completeSignup(email: string, otpCode: string, meta?: { userAgent?: string; ipAddress?: string }) {
    const normalized = email.trim().toLowerCase();
    await this.verifyOtp(normalized, otpCode, "SIGNUP");
    const user = await prisma.user.update({
      where: { email: normalized },
      data: { isEmailVerified: true, lastLoginAt: new Date() },
    });
    const tokens = await this.createSession(user, meta);
    return { user: sanitizeUser(user), tokens };
  }

  /**
   * Strict Argon2id login step 1 — ZERO admin/email bypasses!
   */
  static async loginStep1(email: string, password: string) {
    const normalized = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalized } });
    if (!user || !user.passwordHash) {
      throw new Error("Invalid email or password.");
    }
    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) {
      throw new Error("Invalid email or password.");
    }
    await this.requestOtp(normalized, "LOGIN");
    return { otpSent: true, email: normalized };
  }

  static async loginStep2(
    email: string,
    password: string,
    otpCode: string,
    meta?: { userAgent?: string; ipAddress?: string }
  ) {
    const normalized = email.trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email: normalized } });
    if (!user || !user.passwordHash) throw new Error("Invalid credentials.");
    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) throw new Error("Invalid credentials.");

    await this.verifyOtp(normalized, otpCode, "LOGIN");
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), isEmailVerified: true },
    });
    const tokens = await this.createSession(updated, meta);
    return { user: sanitizeUser(updated), tokens };
  }

  /**
   * Launches an isolated ephemeral Founder Demo Sandbox workspace (< 1s, zero email wait!).
   * Provisions:
   *  - Aarav Sharma (Consumer / Freelancer hero persona) with 425.00 USDC double-entry balance
   *  - Elena Rostova (Global US Client persona) with 1,200.00 USDC balance
   *  - 1 realistic OPEN Invoice with public /pay/[slug] checkout link
   *  - 1 active AI Agent with scoped session key (max $25/tx, $60/day)
   *  - 1 Soulbound ERC-5192 Verified Freelancer credential
   *  - Realistic settled PaymentIntent + X-Ray trace history
   */
  static async launchFounderSandbox(meta?: { userAgent?: string; ipAddress?: string }) {
    if (!getEnv().SANDBOX_DEMO_ENABLED) {
      throw new Error("Sandbox demo mode is disabled.");
    }
    const workspaceId = `ws_${crypto.randomBytes(5).toString("hex")}`;
    return this.seedSandboxWorkspace(workspaceId, meta);
  }

  /**
   * Cleanly resets the caller's own isolated sandbox workspace back to fresh seeded state
   * without affecting any other workspace or live user accounts.
   */
  static async resetSandboxWorkspace(
    workspaceId: string,
    callerUserId: string,
    meta?: { userAgent?: string; ipAddress?: string }
  ) {
    if (!getEnv().SANDBOX_DEMO_ENABLED) {
      throw new Error("Sandbox demo mode is disabled.");
    }
    const existingUsers = await prisma.user.findMany({
      where: { sandboxWorkspaceId: workspaceId },
      select: { id: true, isSandbox: true },
    });
    if (
      existingUsers.length === 0 ||
      !existingUsers.some((u) => u.id === callerUserId) ||
      existingUsers.some((u) => !u.isSandbox)
    ) {
      throw Object.assign(new Error("Unauthorized sandbox workspace reset"), {
        statusCode: 403,
      });
    }

    const userIds = existingUsers.map((u) => u.id);

    await prisma.$transaction(async (tx) => {
      const [intents, invoices, wsAccounts] = await Promise.all([
        tx.paymentIntent.findMany({
          where: { userId: { in: userIds } },
          select: { id: true },
        }),
        tx.invoice.findMany({
          where: { payeeUserId: { in: userIds } },
          select: { id: true },
        }),
        tx.ledgerAccount.findMany({
          where: { ownerUserId: { in: userIds } },
          select: { id: true },
        }),
      ]);

      const intentIds = intents.map((i) => i.id);
      const invoiceIds = invoices.map((i) => i.id);
      const wsAccountIds = wsAccounts.map((a) => a.id);

      const entryIdSet = new Set<string>();
      if (intentIds.length > 0) {
        const byIntent = await tx.journalEntry.findMany({
          where: { intentId: { in: intentIds } },
          select: { id: true },
        });
        for (const e of byIntent) entryIdSet.add(e.id);
      }
      if (wsAccountIds.length > 0) {
        const lines = await tx.journalLine.findMany({
          where: { accountId: { in: wsAccountIds } },
          select: { entryId: true },
        });
        for (const l of lines) entryIdSet.add(l.entryId);
      }
      if (invoiceIds.length > 0) {
        const invoiceKeys = invoiceIds.flatMap((id) => [
          `invoice_release_${id}`,
          `invoice_refund_${id}`,
          `invoice_wallet_fund_${id}`,
        ]);
        const byInv = await tx.journalEntry.findMany({
          where: { idempotencyKey: { in: invoiceKeys } },
          select: { id: true },
        });
        for (const e of byInv) entryIdSet.add(e.id);
      }

      const entryIds = Array.from(entryIdSet);
      const touchedSystemAccountIds = new Set<string>();
      if (entryIds.length > 0) {
        const allLines = await tx.journalLine.findMany({
          where: { entryId: { in: entryIds } },
          select: { accountId: true },
        });
        const wsSet = new Set(wsAccountIds);
        for (const l of allLines) {
          if (!wsSet.has(l.accountId)) touchedSystemAccountIds.add(l.accountId);
        }
        await tx.journalEntry.deleteMany({ where: { id: { in: entryIds } } });
      }

      // Recompute cachedBalance on any shared system:* accounts affected by deleting workspace journals
      for (const sysAccountId of touchedSystemAccountIds) {
        const acc = await tx.ledgerAccount.findUnique({ where: { id: sysAccountId } });
        if (!acc) continue;
        const remainingLines = await tx.journalLine.findMany({
          where: { accountId: sysAccountId },
          select: { direction: true, amount: true },
        });
        let recomputed = 0n;
        for (const line of remainingLines) {
          recomputed += signedDelta(acc.accountType, line.direction, line.amount);
        }
        await tx.ledgerAccount.update({
          where: { id: sysAccountId },
          data: { cachedBalance: recomputed, version: { increment: 1 } },
        });
      }

      await tx.opsException.deleteMany({
        where: {
          OR: [
            ...(intentIds.length > 0 ? [{ intentId: { in: intentIds } }] : []),
            { details: { path: ["workspaceId"], equals: workspaceId } },
          ],
        },
      });
      if (intentIds.length > 0) {
        await tx.outboxEvent.deleteMany({ where: { intentId: { in: intentIds } } });
        await tx.intentTimelineEvent.deleteMany({ where: { intentId: { in: intentIds } } });
      }
      await tx.paymentIntent.deleteMany({ where: { userId: { in: userIds } } });
      await tx.invoice.deleteMany({ where: { payeeUserId: { in: userIds } } });
      await tx.aIAgent.deleteMany({ where: { userId: { in: userIds } } });
      await tx.credential.deleteMany({ where: { userId: { in: userIds } } });
      if (wsAccountIds.length > 0) {
        await tx.ledgerAccount.deleteMany({ where: { id: { in: wsAccountIds } } });
      }
      await tx.auditLog.updateMany({
        where: { actorId: { in: userIds } },
        data: { actorId: null },
      });
      await tx.refreshSession.deleteMany({ where: { userId: { in: userIds } } });
      await tx.user.deleteMany({ where: { id: { in: userIds } } });
    });

    return this.seedSandboxWorkspace(workspaceId, meta);
  }

  private static async seedSandboxWorkspace(
    workspaceId: string,
    meta?: { userAgent?: string; ipAddress?: string }
  ) {
    const suffix = crypto.randomBytes(3).toString("hex");
    const seedNonce = crypto.randomBytes(3).toString("hex");
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const fxRate = getEnv().DEFAULT_INR_PER_USDC;

    const aarav = await this.createUserWithSmartWallet({
      email: `aarav.${suffix}@sandbox.iw3`,
      fullName: "Aarav Sharma",
      handle: `aarav.${suffix}.iw3`,
      upiVpa: "aarav.sharma@okicici",
      isSandbox: true,
      sandboxWorkspaceId: workspaceId,
      sandboxExpiresAt: expiresAt,
      isEmailVerified: true,
    });

    const elena = await this.createUserWithSmartWallet({
      email: `elena.${suffix}@sandbox.iw3`,
      fullName: "Elena Rostova",
      handle: `elena.${suffix}.iw3`,
      upiVpa: "elena@sandbox",
      isSandbox: true,
      sandboxWorkspaceId: workspaceId,
      sandboxExpiresAt: expiresAt,
      isEmailVerified: true,
    });

    // Seed balanced double-entry opening balances
    const aaravOpenUsdc = parseDecimalToAtomic("425.00", 6);
    const elenaOpenUsdc = parseDecimalToAtomic("1200.00", 6);

    await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `sbx_seed_aarav_${workspaceId}_${seedNonce}`,
        entryType: "SANDBOX_OPENING_BALANCE",
        description: "Opening settled UPI deposit for Founder Demo",
        lines: [
          {
            accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: aaravOpenUsdc,
          },
          {
            accountCode: userAccountCode(aarav.id, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: aarav.id,
            direction: "CREDIT",
            amount: aaravOpenUsdc,
          },
        ],
      });

      await LedgerService.postJournal(tx, {
        idempotencyKey: `sbx_seed_elena_${workspaceId}_${seedNonce}`,
        entryType: "SANDBOX_OPENING_BALANCE",
        description: "Opening corporate treasury balance for Global Client persona",
        lines: [
          {
            accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: elenaOpenUsdc,
          },
          {
            accountCode: userAccountCode(elena.id, "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: elena.id,
            direction: "CREDIT",
            amount: elenaOpenUsdc,
          },
        ],
      });
    });

    // Seed 1 settled historical PaymentIntent with full X-Ray timeline
    const seedGasWei = ethers.parseEther("0.00017");
    const sampleIntent = await prisma.paymentIntent.create({
      data: {
        idempotencyKey: `sbx_hist_${workspaceId}_${seedNonce}`,
        userId: aarav.id,
        kind: "ONRAMP",
        status: "SETTLED",
        fiatAmountPaisa: 3627500n,
        cryptoAmountUsdc: aaravOpenUsdc,
        feeUsdc: computeFeeBps(aaravOpenUsdc, 100),
        fxRateInrPerUsdc: fxRate,
        providerName: "sandbox",
        providerRef: `sbx_col_seed_${suffix}`,
        utrRef: `UTR${Date.now().toString().slice(-9)}`,
        userOpHash: ethers.id(`seed_uop_${workspaceId}_${seedNonce}`),
        txHash: ethers.id(`seed_tx_${workspaceId}_${seedNonce}`),
        blockNumber: 7251042n,
        gasPaidWei: seedGasWei,
        gasPaidInrPaisa: computeGasInrPaisa(seedGasWei, getEnv().DEFAULT_INR_PER_ETH),
        indexerLatencyMs: 142,
      },
    });
    await prisma.intentTimelineEvent.createMany({
      data: [
        {
          intentId: sampleIntent.id,
          stage: "INTENT_CREATED",
          actor: "SYSTEM",
          summary: "UPI collect QR generated with 5-minute FX quote lock",
          payload: { fxRate, amountInr: "36275.00" },
        },
        {
          intentId: sampleIntent.id,
          stage: "WEBHOOK_VERIFIED",
          actor: "WEBHOOK",
          summary: "HMAC-SHA256 BANK_SETTLED webhook verified & deduplicated",
          payload: { signatureValid: true, provider: "sandbox", utrRef: sampleIntent.utrRef },
        },
        {
          intentId: sampleIntent.id,
          stage: "ONCHAIN_CONFIRMED",
          actor: "INDEXER",
          summary: "SettlementVault.dispenseDeposit confirmed on Sepolia; User paid ₹0.00 gas",
          payload: { txHash: sampleIntent.txHash, sponsored: true },
        },
      ],
    });

    // Seed 1 live OPEN invoice for instant public /pay/[slug] demo
    const invoiceAmount = parseDecimalToAtomic("250.00", 6);
    const invSlug = `inv-${suffix}-design`;
    await prisma.invoice.create({
      data: {
        slug: invSlug,
        chainInvoiceId: ethers.id(invSlug),
        payeeUserId: aarav.id,
        clientName: "Elena Rostova (Acme AI Labs)",
        clientEmail: elena.email,
        title: "Design System & API Integration Sprint",
        description: "Milestone 1: Checkout UX redesign, SDK docs, and Sepolia escrow integration.",
        amountUsdc: invoiceAmount,
        feeUsdc: computeFeeBps(invoiceAmount, getEnv().PROTOCOL_FEE_BPS),
        amountInrQuote: BigInt(Math.round(250 * fxRate * 100)),
        status: "OPEN",
        autoReleaseAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    // Seed 1 active AI Agent with scoped session key ($25/tx, $60/day)
    const agentWallet = ethers.Wallet.createRandom();
    await prisma.aIAgent.create({
      data: {
        userId: aarav.id,
        name: "CloudOps Compute Agent",
        purpose: "Pays GPU inference & API quota invoices within strict on-chain session caps.",
        sessionKeyAddress: agentWallet.address,
        sessionKeyEnc: encryptSecret(agentWallet.privateKey, getEnv().SESSION_KEY_ENCRYPTION_KEY),
        maxPerTxUsdc: parseDecimalToAtomic("25.00", 6),
        dailyCapUsdc: parseDecimalToAtomic("60.00", 6),
        spentTodayUsdc: parseDecimalToAtomic("12.00", 6),
        windowResetAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        allowedTarget: getEnv().USDC_ADDRESS || null,
        allowedSelector: "0xa9059cbb", // ERC-20 transfer(address,uint256)
        validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        active: true,
      },
    });

    // Seed 1 Soulbound ERC-5192 credential
    const credNonce = 1n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 86400);
    const sig = await signCredentialMintPermit({
      to: aarav.smartWalletAddress,
      credentialType: "VERIFIED_FREELANCER",
      metadataURI: `https://invisibleweb3.app/meta/credentials/founder-${suffix}.json`,
      nonce: credNonce,
      deadline,
    });
    const maxToken = await prisma.credential.aggregate({ _max: { tokenId: true } });
    const nextTokenId = (maxToken._max.tokenId ?? 1000) + 1;
    await prisma.credential.create({
      data: {
        userId: aarav.id,
        tokenId: nextTokenId,
        credentialType: "VERIFIED_FREELANCER",
        title: "Verified Global Freelancer",
        description: "Non-transferable ERC-5192 badge proving KYC-verified identity & zero dispute history.",
        metadataURI: `https://invisibleweb3.app/meta/credentials/founder-${suffix}.json`,
        issuerSignature: sig,
        nonce: credNonce,
        mintTxHash: ethers.id(`seed_cred_${workspaceId}`),
        isSoulbound: true,
      },
    });

    const tokens = await this.createSession(aarav, meta);
    return {
      user: sanitizeUser(aarav),
      workspaceId,
      personas: [
        { key: "consumer", label: "Aarav Sharma (Consumer / Freelancer)", userId: aarav.id, email: aarav.email },
        { key: "client", label: "Elena Rostova (Global Client)", userId: elena.id, email: elena.email },
      ],
      sampleInvoiceSlug: invSlug,
      tokens,
    };
  }

  /**
   * Switches active persona inside the caller's own isolated sandbox workspace ONLY.
   */
  static async switchSandboxPersona(
    currentWorkspaceId: string,
    targetUserId: string,
    meta?: { userAgent?: string; ipAddress?: string }
  ) {
    const target = await prisma.user.findUnique({ where: { id: targetUserId } });
    if (!target || !target.isSandbox || target.sandboxWorkspaceId !== currentWorkspaceId) {
      throw Object.assign(new Error("Unauthorized sandbox persona switch"), {
        statusCode: 403,
      });
    }
    const tokens = await this.createSession(target, meta);
    return { user: sanitizeUser(target), tokens };
  }
}

export function sanitizeUser(user: any) {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    fullName: user.fullName,
    handle: user.handle,
    upiVpa: user.upiVpa,
    role: user.role,
    kycTier: user.kycTier,
    isEmailVerified: user.isEmailVerified,
    isSandbox: user.isSandbox,
    sandboxWorkspaceId: user.sandboxWorkspaceId,
    smartWalletAddress: user.smartWalletAddress,
    walletDeployed: user.walletDeployed,
    createdAt: user.createdAt,
  };
}
