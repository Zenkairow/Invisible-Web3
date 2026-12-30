import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import crypto from "crypto";
import { ethers } from "ethers";
import { getCorsOrigins, getEnv, getRefreshCookieOptions } from "./config/env";
import { prisma } from "./db/prisma";
import { logger } from "./utils/logger";
import { AuthService, sanitizeUser } from "./modules/auth/AuthService";
import {
  errorHandler,
  requireAuth,
  requireIdempotencyKey,
  requireOpsOrSandboxDemo,
  requireOpsOrSandboxRead,
} from "./middleware/auth";
import { LedgerService } from "./modules/ledger/LedgerService";
import { IntentService } from "./modules/intents/IntentService";
import { getActiveRailProvider } from "./modules/rails/RazorpayXProvider";
import { OpsService } from "./modules/ops/OpsService";
import { EventHub } from "./modules/sse/EventHub";
import { OutboxWorker } from "./modules/worker/OutboxWorker";
import { ChainEventIndexer, SolvencyReconciler } from "./modules/indexer/ChainIndexer";
import { getFxRates } from "./modules/fx/FxPriceService";
import { HealthService } from "./modules/health/HealthService";
import {
  computeFeeBps,
  formatAtomic,
  jsonSafe,
  parseDecimalToAtomic,
} from "./utils/money";
import { encryptSecret } from "./utils/crypto";
import {
  executeEscrowRelease,
  readOnChainSolvencyMetrics,
} from "./modules/aa/BundlerClient";

const app = express();
const env = getEnv();

app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use(
  cors({
    origin: (origin, cb) => {
      const allowed = getCorsOrigins();
      if (!origin || allowed.includes(origin) || allowed.includes("*")) {
        cb(null, true);
      } else {
        cb(new Error(`CORS blocked origin: ${origin}`));
      }
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
  })
);
app.use(cookieParser());

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

// -----------------------------------------------------------------------------
// 1. WEBHOOK RECEIVERS (MUST be mounted with express.raw BEFORE express.json!)
// -----------------------------------------------------------------------------
app.post(
  "/api/webhooks/fiat/:provider",
  express.raw({ type: "application/json", limit: "256kb" }),
  async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(JSON.stringify(req.body || {}));
      const rail = getActiveRailProvider();
      const verified = rail.verifyWebhook(rawBody, req.headers);

      if (!verified.valid || !verified.event) {
        await prisma.webhookReceipt
          .create({
            data: {
              provider: req.params.provider,
              externalEventId: `rej_${crypto.randomBytes(8).toString("hex")}`,
              signatureValid: false,
              signatureHeader: String(req.headers["x-iw3-signature"] || "").slice(0, 32),
              eventType: "UNKNOWN",
              payload: {},
              status: "REJECTED_SIGNATURE",
              error: verified.reason,
            },
          })
          .catch(() => {});
        res.status(401).json({ error: verified.reason || "Invalid webhook signature" });
        return;
      }

      const result = await IntentService.handleVerifiedWebhook(verified.event);
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      next(err);
    }
  }
);

app.use(express.json({ limit: "1mb" }));

// -----------------------------------------------------------------------------
// 2. HEALTH & PUBLIC METRICS / CHECKOUT
// -----------------------------------------------------------------------------
app.get("/healthz", (_req, res) => {
  res.json({ ok: true, service: "invisible-web3-v2", timestamp: new Date().toISOString() });
});

app.get("/readyz", async (_req, res) => {
  try {
    const status = await HealthService.getReadiness();
    res.status(status.ok ? 200 : 503).json(status);
  } catch {
    res.status(503).json({
      ok: false,
      db: "error",
      rpc: "skipped",
      contractsConfigured: false,
      railMode: env.FIAT_RAIL_MODE,
      usdcMode: env.USDC_MODE,
      fxSource: "fallback",
      cookieSameSite: env.COOKIE_SAME_SITE,
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }
});

app.get("/api/public/metrics", async (_req, res, next) => {
  try {
    const [chain, liability, intentCount, fx] = await Promise.all([
      readOnChainSolvencyMetrics(),
      LedgerService.getTotalUserLiabilityUsdc(prisma),
      prisma.paymentIntent.count({ where: { status: "SETTLED" } }),
      getFxRates(),
    ]);
    const totalAssets = chain.vaultBalanceUsdc + chain.escrowBalanceUsdc;
    const reserveRatio =
      liability === 0n ? 100 : Number((totalAssets * 10_000n) / liability) / 100;

    res.json(
      jsonSafe({
        chainId: env.CHAIN_ID,
        network: "Ethereum Sepolia",
        entryPointVersion: "v0.7",
        usdcMode: env.USDC_MODE,
        reserveRatioPct: Math.min(reserveRatio, 999.99).toFixed(2),
        settledCount: intentCount,
        totalSponsoredOps: Number(chain.totalSponsoredOps),
        fxRateInrPerUsdc: fx.inrPerUsdc,
        fxRateInrPerEth: fx.inrPerEth,
        fxMeta: {
          source: fx.source,
          updatedAt: fx.updatedAt,
          inrPerUsdc: fx.inrPerUsdc,
          inrPerEth: fx.inrPerEth,
        },
        contracts: {
          entryPoint: env.ENTRY_POINT_ADDRESS,
          accountFactory: env.ACCOUNT_FACTORY_ADDRESS || null,
          sponsorPaymaster: env.SPONSOR_PAYMASTER_ADDRESS || null,
          settlementVault: env.SETTLEMENT_VAULT_ADDRESS || null,
          invoiceEscrow: env.INVOICE_ESCROW_ADDRESS || null,
          credentialRegistry: env.CREDENTIAL_REGISTRY_ADDRESS || null,
          usdc: env.USDC_ADDRESS || null,
        },
      })
    );
  } catch (err) {
    next(err);
  }
});

app.get("/api/public/invoices/:slug", async (req, res, next) => {
  try {
    const invoice = await prisma.invoice.findUnique({
      where: { slug: req.params.slug },
      include: {
        payeeUser: { select: { fullName: true, handle: true, smartWalletAddress: true } },
      },
    });
    if (!invoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }
    res.json(
      jsonSafe({
        invoice,
        fxRateInrPerUsdc: env.DEFAULT_INR_PER_USDC,
        escrowContract: env.INVOICE_ESCROW_ADDRESS || null,
        usdcAddress: env.USDC_ADDRESS || null,
      })
    );
  } catch (err) {
    next(err);
  }
});

app.post("/api/public/invoices/:slug/pay-upi", requireIdempotencyKey, async (req, res, next) => {
  try {
    const invoice = await prisma.invoice.findUnique({ where: { slug: req.params.slug } });
    if (!invoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }
    if (invoice.status !== "OPEN") {
      res.status(409).json({ error: `Invoice is already ${invoice.status}` });
      return;
    }

    const body = z
      .object({ chaosMode: z.string().optional() })
      .parse(req.body || {});
    const fxRate = env.DEFAULT_INR_PER_USDC;
    const inrPaisa =
      invoice.amountInrQuote ??
      BigInt(Math.round(Number(formatAtomic(invoice.amountUsdc, 6, 2)) * fxRate * 100));

    // Attribute payment intent to invoice payee's sandbox client if exists, else payee
    const result = await IntentService.initiateOnRamp({
      userId: invoice.payeeUserId,
      idempotencyKey: req.idempotencyKey!,
      amountInrPaisa: inrPaisa,
      invoiceId: invoice.id,
      chaosMode: body.chaosMode,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

app.post("/api/public/invoices/:slug/simulate-pay", authLimiter, async (req, res, next) => {
  try {
    if (!getEnv().SANDBOX_DEMO_ENABLED) {
      res.status(403).json({ error: "Sandbox demo mode is disabled" });
      return;
    }
    const body = z
      .object({
        intentId: z.string().min(1),
        chaosMode: z.string().optional(),
      })
      .parse(req.body);

    const invoice = await prisma.invoice.findUnique({ where: { slug: req.params.slug } });
    if (!invoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }
    if (invoice.status !== "OPEN") {
      res.status(409).json({ error: `Invoice is already ${invoice.status}` });
      return;
    }

    const intent = await prisma.paymentIntent.findUnique({ where: { id: body.intentId } });
    if (!intent || intent.invoiceId !== invoice.id) {
      res.status(404).json({ error: "Payment intent not found for this invoice" });
      return;
    }
    if (intent.providerName !== "sandbox") {
      res.status(400).json({ error: "Sandbox simulation is only available on sandbox payment rail" });
      return;
    }

    const out = await IntentService.triggerSandboxCollectSimulation(
      intent.id,
      intent.userId,
      body.chaosMode
    );
    res.json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/public/invoices/:slug/record-wallet-fund", async (req, res, next) => {
  try {
    const body = z
      .object({
        txHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/, "Invalid transaction hash format"),
        payerAddress: z
          .string()
          .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid wallet address format")
          .optional(),
      })
      .parse(req.body);
    const out = await IntentService.recordWalletInvoiceFund({
      slug: req.params.slug,
      txHash: body.txHash,
      payerAddress: body.payerAddress,
    });
    res.json(out);
  } catch (err) {
    next(err);
  }
});

app.get("/api/public/invoices/:slug/events", async (req, res, next) => {
  try {
    const invoice = await prisma.invoice.findUnique({
      where: { slug: req.params.slug },
      select: { slug: true, status: true },
    });
    if (!invoice) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(
      `event: connected\ndata: ${JSON.stringify({ ok: true, slug: invoice.slug, status: invoice.status })}\n\n`
    );

    const unregister = EventHub.register({
      id: crypto.randomUUID(),
      res,
      publicSlug: invoice.slug,
    });
    req.on("close", unregister);
  } catch (err) {
    next(err);
  }
});

app.get("/api/public/credentials/:tokenId", async (req, res, next) => {
  try {
    const tokenId = Number(req.params.tokenId);
    if (!Number.isInteger(tokenId)) {
      res.status(400).json({ error: "Invalid tokenId" });
      return;
    }
    const cred = await prisma.credential.findUnique({
      where: { tokenId },
      include: { user: { select: { fullName: true, handle: true, smartWalletAddress: true } } },
    });
    if (!cred) {
      res.status(404).json({ error: "Credential not found" });
      return;
    }
    res.json(
      jsonSafe({
        credential: cred,
        standard: "ERC-5192 (Soulbound)",
        contractAddress: env.CREDENTIAL_REGISTRY_ADDRESS || null,
        valid: !cred.revoked,
      })
    );
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// 3. AUTHENTICATION ROUTES (Zero Dev Bypasses!)
// -----------------------------------------------------------------------------
app.post("/api/auth/sandbox", authLimiter, async (req, res, next) => {
  try {
    const session = await AuthService.launchFounderSandbox({
      userAgent: req.headers["user-agent"],
      ipAddress: req.ip,
    });
    res.cookie("iw3_rt", session.tokens.refreshToken, getRefreshCookieOptions());
    res.status(201).json({
      accessToken: session.tokens.accessToken,
      user: session.user,
      workspaceId: session.workspaceId,
      personas: session.personas,
      sampleInvoiceSlug: session.sampleInvoiceSlug,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/sandbox/reset", requireAuth, async (req, res, next) => {
  try {
    if (!req.auth!.isSandbox || !req.auth!.sandboxWorkspaceId) {
      res.status(403).json({ error: "Only available in sandbox workspace" });
      return;
    }
    const session = await AuthService.resetSandboxWorkspace(
      req.auth!.sandboxWorkspaceId,
      req.auth!.userId,
      { userAgent: req.headers["user-agent"], ipAddress: req.ip }
    );
    res.cookie("iw3_rt", session.tokens.refreshToken, getRefreshCookieOptions());
    res.json({
      accessToken: session.tokens.accessToken,
      user: session.user,
      workspaceId: session.workspaceId,
      personas: session.personas,
      sampleInvoiceSlug: session.sampleInvoiceSlug,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/signup", authLimiter, async (req, res, next) => {
  try {
    const body = z
      .object({
        email: z.string().email(),
        fullName: z.string().min(2).max(80),
        password: z
          .string()
          .min(8)
          .regex(/[A-Z]/, "Must contain an uppercase letter")
          .regex(/[a-z]/, "Must contain a lowercase letter")
          .regex(/[0-9]/, "Must contain a number")
          .regex(/[^A-Za-z0-9]/, "Must contain a special character"),
      })
      .parse(req.body);
    const out = await AuthService.signup(body);
    res.json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/signup/verify", authLimiter, async (req, res, next) => {
  try {
    const body = z
      .object({ email: z.string().email(), otp: z.string().length(6) })
      .parse(req.body);
    const result = await AuthService.completeSignup(body.email, body.otp, {
      userAgent: req.headers["user-agent"],
      ipAddress: req.ip,
    });
    res.cookie("iw3_rt", result.tokens.refreshToken, getRefreshCookieOptions());
    res.json({ accessToken: result.tokens.accessToken, user: result.user });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/login-step1", authLimiter, async (req, res, next) => {
  try {
    const body = z
      .object({ email: z.string().email(), password: z.string().min(1) })
      .parse(req.body);
    const out = await AuthService.loginStep1(body.email, body.password);
    res.json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/login", authLimiter, async (req, res, next) => {
  try {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string().min(1),
        otp: z.string().length(6),
      })
      .parse(req.body);
    const result = await AuthService.loginStep2(body.email, body.password, body.otp, {
      userAgent: req.headers["user-agent"],
      ipAddress: req.ip,
    });
    res.cookie("iw3_rt", result.tokens.refreshToken, getRefreshCookieOptions());
    res.json({ accessToken: result.tokens.accessToken, user: result.user });
  } catch (err) {
    next(err);
  }
});

app.post("/api/auth/refresh", async (req, res, next) => {
  try {
    const rt = req.cookies?.iw3_rt;
    if (!rt) {
      res.status(401).json({ error: "No refresh session" });
      return;
    }
    const result = await AuthService.rotateRefreshToken(rt, {
      userAgent: req.headers["user-agent"],
      ipAddress: req.ip,
    });
    res.cookie("iw3_rt", result.tokens.refreshToken, getRefreshCookieOptions());
    res.json({ accessToken: result.tokens.accessToken, user: result.user });
  } catch {
    res.status(401).json({ error: "Refresh session invalid or expired" });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  await AuthService.revokeRefreshToken(req.cookies?.iw3_rt);
  const { httpOnly, sameSite, secure, path } = getRefreshCookieOptions();
  res.clearCookie("iw3_rt", { httpOnly, sameSite, secure, path });
  res.json({ ok: true });
});

app.post("/api/auth/sandbox/switch", requireAuth, async (req, res, next) => {
  try {
    if (!req.auth!.isSandbox || !req.auth!.sandboxWorkspaceId) {
      res.status(403).json({ error: "Only available in sandbox workspace" });
      return;
    }
    const body = z.object({ targetUserId: z.string().min(1) }).parse(req.body);
    const result = await AuthService.switchSandboxPersona(
      req.auth!.sandboxWorkspaceId,
      body.targetUserId,
      { userAgent: req.headers["user-agent"], ipAddress: req.ip }
    );
    res.cookie("iw3_rt", result.tokens.refreshToken, getRefreshCookieOptions());
    res.json({ accessToken: result.tokens.accessToken, user: result.user });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// 4. PROTECTED API & UNIFIED SSE STREAM
// -----------------------------------------------------------------------------
app.get("/api/events", requireAuth, (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const unregister = EventHub.register({
    id: crypto.randomUUID(),
    res,
    userId: req.auth!.userId,
    role: req.auth!.role,
    workspaceId: req.auth!.sandboxWorkspaceId,
  });
  req.on("close", unregister);
});

app.get("/api/profile", requireAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.auth!.userId } });
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    res.json({ user: sanitizeUser(user) });
  } catch (err) {
    next(err);
  }
});

app.patch("/api/profile", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        fullName: z.string().trim().min(2).max(80).optional(),
        upiVpa: z
          .string()
          .trim()
          .min(3)
          .max(80)
          .regex(/^[a-zA-Z0-9._-]+@[a-zA-Z0-9]+$/, "Enter a valid UPI ID (e.g. name@okicici)")
          .nullable()
          .optional(),
      })
      .refine((v) => v.fullName !== undefined || v.upiVpa !== undefined, {
        message: "Provide fullName or upiVpa to update",
      })
      .parse(req.body);

    const data: { fullName?: string; upiVpa?: string | null } = {};
    if (body.fullName !== undefined) data.fullName = body.fullName;
    if (body.upiVpa !== undefined) data.upiVpa = body.upiVpa;

    const updated = await prisma.user.update({
      where: { id: req.auth!.userId },
      data,
    });
    res.json({ user: sanitizeUser(updated) });
  } catch (err) {
    next(err);
  }
});

app.get("/api/dashboard/overview", requireAuth, async (req, res, next) => {
  try {
    const userId = req.auth!.userId;
    const [user, balances, intents, invoices, agents, credentials, sandboxUsers, fx] =
      await Promise.all([
        prisma.user.findUniqueOrThrow({ where: { id: userId } }),
        LedgerService.getUserBalances(prisma, userId),
        prisma.paymentIntent.findMany({
          where: { OR: [{ userId }, { recipientUserId: userId }] },
          orderBy: { createdAt: "desc" },
          take: 30,
          include: { timelineEvents: { orderBy: { createdAt: "asc" } } },
        }),
        prisma.invoice.findMany({
          where: { payeeUserId: userId },
          orderBy: { createdAt: "desc" },
        }),
        prisma.aIAgent.findMany({
          where: { userId },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            purpose: true,
            sessionKeyAddress: true,
            maxPerTxUsdc: true,
            dailyCapUsdc: true,
            spentTodayUsdc: true,
            validUntil: true,
            active: true,
            allowedSelector: true,
            createdAt: true,
          },
        }),
        prisma.credential.findMany({
          where: { userId },
          orderBy: { createdAt: "desc" },
        }),
        req.auth!.sandboxWorkspaceId
          ? prisma.user.findMany({
              where: { sandboxWorkspaceId: req.auth!.sandboxWorkspaceId },
              select: { id: true, fullName: true, handle: true, email: true },
            })
          : Promise.resolve([]),
        getFxRates(),
      ]);

    const fxRate = fx.inrPerUsdc;
    const availableInrPaisa =
      (balances.availableUsdc * BigInt(Math.round(fxRate * 10_000))) / 100_000_000n;

    res.json(
      jsonSafe({
        user: sanitizeUser(user),
        fxRateInrPerUsdc: fxRate,
        fxMeta: {
          source: fx.source,
          updatedAt: fx.updatedAt,
          inrPerEth: fx.inrPerEth,
        },
        balances: {
          ...balances,
          availableUsdcFormatted: formatAtomic(balances.availableUsdc, 6, 2),
          pendingUsdcFormatted: formatAtomic(balances.pendingUsdc, 6, 2),
          withdrawalHoldUsdcFormatted: formatAtomic(balances.withdrawalHoldUsdc, 6, 2),
          availableInrFormatted: formatAtomic(availableInrPaisa, 2, 2),
        },
        intents,
        invoices,
        agents,
        credentials,
        personas: sandboxUsers,
        railMode: env.FIAT_RAIL_MODE,
        usdcMode: env.USDC_MODE,
        chainId: env.CHAIN_ID,
      })
    );
  } catch (err) {
    next(err);
  }
});

// Unified Money Intents
app.post("/api/intents/onramp", requireAuth, requireIdempotencyKey, async (req, res, next) => {
  try {
    const body = z
      .object({
        amountInr: z.union([z.string(), z.number()]),
        chaosMode: z
          .enum(["NORMAL", "SLOW", "DUPLICATE_WEBHOOK", "NAME_MISMATCH"])
          .optional(),
      })
      .parse(req.body);
    const amountInrPaisa = parseDecimalToAtomic(body.amountInr, 2);
    const out = await IntentService.initiateOnRamp({
      userId: req.auth!.userId,
      idempotencyKey: req.idempotencyKey!,
      amountInrPaisa,
      chaosMode: body.chaosMode,
    });
    res.status(out.duplicate ? 200 : 201).json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/intents/offramp", requireAuth, requireIdempotencyKey, async (req, res, next) => {
  try {
    const body = z
      .object({
        amountUsdc: z.union([z.string(), z.number()]),
        destinationVpa: z.string().min(3).max(80).regex(/@/, "Enter a valid UPI ID (e.g. name@okicici)"),
        chaosMode: z.enum(["NORMAL", "SLOW", "PAYOUT_FAIL"]).optional(),
      })
      .parse(req.body);
    const amountUsdc = parseDecimalToAtomic(body.amountUsdc, 6);
    const out = await IntentService.initiateOffRamp({
      userId: req.auth!.userId,
      idempotencyKey: req.idempotencyKey!,
      amountUsdc,
      destinationVpa: body.destinationVpa.trim(),
      chaosMode: body.chaosMode,
    });
    res.status(out.duplicate ? 200 : 202).json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/intents/transfer", requireAuth, requireIdempotencyKey, async (req, res, next) => {
  try {
    const body = z
      .object({
        recipient: z.string().min(2).max(120),
        amountUsdc: z.union([z.string(), z.number()]),
        note: z.string().max(120).optional(),
      })
      .parse(req.body);
    const out = await IntentService.initiateP2PTransfer({
      senderUserId: req.auth!.userId,
      idempotencyKey: req.idempotencyKey!,
      recipientIdentifier: body.recipient,
      amountUsdc: parseDecimalToAtomic(body.amountUsdc, 6),
      note: body.note,
    });
    res.status(out.duplicate ? 200 : 201).json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/sandbox/intents/:id/simulate-pay", requireAuth, async (req, res, next) => {
  try {
    const body = z.object({ chaosMode: z.string().optional() }).parse(req.body || {});
    const out = await IntentService.triggerSandboxCollectSimulation(
      req.params.id,
      req.auth!.userId,
      body.chaosMode
    );
    res.json(out);
  } catch (err) {
    next(err);
  }
});

app.get("/api/intents/:id/xray", requireAuth, async (req, res, next) => {
  try {
    const trace = await IntentService.getXRayTrace(
      req.params.id,
      req.auth!.userId,
      req.auth!.role
    );
    res.json(trace);
  } catch (err) {
    next(err);
  }
});

app.get("/api/intents/:id/receipt", requireAuth, async (req, res, next) => {
  try {
    const receipt = await IntentService.getReceipt(
      req.params.id,
      req.auth!.userId,
      req.auth!.role
    );
    res.json(receipt);
  } catch (err) {
    next(err);
  }
});

// Invoices & Escrow
app.post("/api/invoices", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        title: z.string().min(3).max(100),
        description: z.string().min(3).max(500),
        clientName: z.string().min(2).max(80),
        clientEmail: z.string().email(),
        amountUsdc: z.union([z.string(), z.number()]),
        autoReleaseDays: z.coerce.number().int().min(1).max(60).default(7),
      })
      .parse(req.body);
    const amountUsdc = parseDecimalToAtomic(body.amountUsdc, 6);
    if (amountUsdc < 1_000000n) throw new Error("Invoice amount must be at least $1.00 USDC");
    const slug = `inv-${crypto.randomBytes(4).toString("hex")}`;
    const invoice = await prisma.invoice.create({
      data: {
        slug,
        chainInvoiceId: ethers.id(slug),
        payeeUserId: req.auth!.userId,
        title: body.title,
        description: body.description,
        clientName: body.clientName,
        clientEmail: body.clientEmail,
        amountUsdc,
        feeUsdc: computeFeeBps(amountUsdc, env.PROTOCOL_FEE_BPS),
        amountInrQuote: BigInt(
          Math.round(Number(formatAtomic(amountUsdc, 6, 2)) * env.DEFAULT_INR_PER_USDC * 100)
        ),
        autoReleaseAt: new Date(Date.now() + body.autoReleaseDays * 86400_000),
      },
    });
    res.status(201).json(jsonSafe({ invoice }));
  } catch (err) {
    next(err);
  }
});

app.post("/api/invoices/:id/release", requireAuth, async (req, res, next) => {
  try {
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: req.params.id },
      include: { payeeUser: true },
    });
    if (invoice.payeeUserId !== req.auth!.userId && req.auth!.role !== "OPS_ADMIN") {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (invoice.status !== "FUNDED" && invoice.status !== "DELIVERED") {
      res.status(409).json({ error: `Cannot release invoice in status ${invoice.status}` });
      return;
    }

    const proof = await executeEscrowRelease(
      invoice.chainInvoiceId,
      invoice.payeeUser.smartWalletAddress
    );
    const netUsdc = invoice.amountUsdc - invoice.feeUsdc;

    await prisma.$transaction(async (tx) => {
      await LedgerService.postJournal(tx, {
        idempotencyKey: `invoice_release_${invoice.id}`,
        entryType: "INVOICE_ESCROW_RELEASED",
        description: `Released invoice "${invoice.title}" (1% protocol fee routed to Treasury)`,
        txHash: proof.txHash,
        lines: [
          {
            accountCode: "system:escrow_pool:usdc",
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: invoice.amountUsdc,
          },
          {
            accountCode: `user:${invoice.payeeUserId}:usdc:available`,
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: invoice.payeeUserId,
            direction: "CREDIT",
            amount: netUsdc,
          },
          ...(invoice.feeUsdc > 0n
            ? [
                {
                  accountCode: "system:fees:usdc",
                  accountType: "REVENUE" as const,
                  currency: "USDC" as const,
                  direction: "CREDIT" as const,
                  amount: invoice.feeUsdc,
                },
              ]
            : []),
        ],
      });
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: "RELEASED", releasedTxHash: proof.txHash },
      });
    });

    await EventHub.publish({
      type: "invoice.updated",
      publicSlug: invoice.slug,
      userId: invoice.payeeUserId,
      data: {
        invoiceId: invoice.id,
        slug: invoice.slug,
        status: "RELEASED",
        releasedTxHash: proof.txHash,
      },
    });
    res.json(jsonSafe({ ok: true, txHash: proof.txHash, netUsdc }));
  } catch (err) {
    next(err);
  }
});

app.post("/api/invoices/:id/deliver", requireAuth, async (req, res, next) => {
  try {
    const invoice = await IntentService.deliverInvoice(
      req.params.id,
      req.auth!.userId,
      req.auth!.role
    );
    res.json({ ok: true, invoice });
  } catch (err) {
    next(err);
  }
});

app.post("/api/invoices/:id/dispute", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({ reason: z.string().min(3).max(500) })
      .parse(req.body);
    const invoice = await IntentService.disputeInvoice(
      req.params.id,
      req.auth!,
      body.reason.trim()
    );
    res.json({ ok: true, invoice });
  } catch (err) {
    next(err);
  }
});

app.post("/api/invoices/:id/refund", requireAuth, async (req, res, next) => {
  try {
    const out = await IntentService.refundInvoice(req.params.id, req.auth!, req.ip);
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// AI Agents (Scoped Session Keys)
app.post("/api/agents", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        name: z.string().min(2).max(60),
        purpose: z.string().min(3).max(200),
        maxPerTxUsdc: z.union([z.string(), z.number()]),
        dailyCapUsdc: z.union([z.string(), z.number()]),
        validDays: z.coerce.number().int().min(1).max(365).default(30),
      })
      .parse(req.body);
    const maxPerTx = parseDecimalToAtomic(body.maxPerTxUsdc, 6);
    const dailyCap = parseDecimalToAtomic(body.dailyCapUsdc, 6);
    if (maxPerTx > dailyCap) throw new Error("maxPerTx cannot exceed dailyCap");
    const wallet = ethers.Wallet.createRandom();

    const agent = await prisma.aIAgent.create({
      data: {
        userId: req.auth!.userId,
        name: body.name,
        purpose: body.purpose,
        sessionKeyAddress: wallet.address,
        sessionKeyEnc: encryptSecret(wallet.privateKey, env.SESSION_KEY_ENCRYPTION_KEY),
        maxPerTxUsdc: maxPerTx,
        dailyCapUsdc: dailyCap,
        windowResetAt: new Date(Date.now() + 86400_000),
        allowedTarget: env.USDC_ADDRESS || null,
        allowedSelector: "0xa9059cbb",
        validUntil: new Date(Date.now() + body.validDays * 86400_000),
        active: true,
      },
      select: {
        id: true,
        name: true,
        purpose: true,
        sessionKeyAddress: true,
        maxPerTxUsdc: true,
        dailyCapUsdc: true,
        spentTodayUsdc: true,
        validUntil: true,
        active: true,
        allowedSelector: true,
      },
    });
    res.status(201).json(jsonSafe({ agent }));
  } catch (err) {
    next(err);
  }
});

app.post("/api/agents/:id/spend", requireAuth, requireIdempotencyKey, async (req, res, next) => {
  try {
    const body = z
      .object({
        amountUsdc: z.union([z.string(), z.number()]),
        vendor: z.string().min(2).max(80).default("OpenRouter Inference API"),
      })
      .parse(req.body);
    const out = await IntentService.runAgentSpendSimulation({
      userId: req.auth!.userId,
      agentId: req.params.id,
      amountUsdc: parseDecimalToAtomic(body.amountUsdc, 6),
      vendor: body.vendor,
      idempotencyKey: req.idempotencyKey!,
    });
    res.status(out.blocked ? 422 : out.duplicate ? 200 : 202).json(out);
  } catch (err) {
    next(err);
  }
});

app.post("/api/agents/:id/revoke", requireAuth, async (req, res, next) => {
  try {
    const updated = await prisma.aIAgent.updateMany({
      where: { id: req.params.id, userId: req.auth!.userId },
      data: { active: false },
    });
    if (updated.count === 0) {
      res.status(404).json({ error: "Agent not found" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Soulbound ERC-5192 Credentials
app.post("/api/credentials/claim", requireAuth, async (req, res, next) => {
  try {
    const body = z
      .object({
        credentialType: z.enum(["VERIFIED_FREELANCER", "FOUNDER_PASS", "TEN_SETTLED_INVOICES"]),
      })
      .parse(req.body);
    const catalog = {
      VERIFIED_FREELANCER: {
        title: "Verified Global Freelancer",
        description: "EIP-712 issued Soulbound identity credential proving clean settlement history.",
      },
      FOUNDER_PASS: {
        title: "Invisible Web3 Founder Pass",
        description: "ERC-5192 commemorative badge minted gaslessly through SponsorPaymaster.",
      },
      TEN_SETTLED_INVOICES: {
        title: "Trusted Escrow Builder",
        description: "Reputation attestation bound permanently to your ERC-4337 smart account.",
      },
    }[body.credentialType];
    const cred = await IntentService.issueCredential({
      userId: req.auth!.userId,
      credentialType: body.credentialType,
      title: catalog.title,
      description: catalog.description,
    });
    res.status(201).json({ credential: cred });
  } catch (err) {
    next(err);
  }
});

// Ops, Solvency & Risk Console
app.get("/api/ops/overview", requireAuth, requireOpsOrSandboxRead, async (_req, res, next) => {
  try {
    res.json(await OpsService.getOverview());
  } catch (err) {
    next(err);
  }
});

app.get("/api/ops/preflight", requireAuth, requireOpsOrSandboxRead, async (_req, res, next) => {
  try {
    res.json(await HealthService.getOpsPreflight());
  } catch (err) {
    next(err);
  }
});

app.post("/api/ops/reconcile", requireAuth, requireOpsOrSandboxDemo, async (_req, res) => {
  try {
    const snapshot = await new SolvencyReconciler().runOnce();
    res.json(jsonSafe({ ok: true, snapshot }));
  } catch (err: any) {
    res.status(503).json({ ok: false, error: err?.message || "Reconciliation failed" });
  }
});

app.get("/api/ops/webhooks", requireAuth, requireOpsOrSandboxRead, async (req, res, next) => {
  try {
    const query = z
      .object({
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        status: z.string().min(1).max(40).optional(),
        provider: z.string().min(1).max(40).optional(),
      })
      .parse(req.query);
    res.json(await OpsService.getWebhooks(query));
  } catch (err) {
    next(err);
  }
});

app.get("/api/ops/export/audit.csv", requireAuth, requireOpsOrSandboxRead, async (_req, res, next) => {
  try {
    const csv = await OpsService.exportAuditCsv();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="audit-log.csv"');
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

app.get("/api/ops/export/ledger.csv", requireAuth, requireOpsOrSandboxRead, async (_req, res, next) => {
  try {
    const csv = await OpsService.exportLedgerCsv();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="ledger-journal.csv"');
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

app.patch("/api/ops/circuit-breakers", requireAuth, requireOpsOrSandboxRead, async (req, res, next) => {
  try {
    const body = z
      .object({
        onrampPaused: z.boolean().optional(),
        offrampPaused: z.boolean().optional(),
        sponsorshipPaused: z.boolean().optional(),
        invoicesPaused: z.boolean().optional(),
      })
      .parse(req.body);
    res.json(await OpsService.updateCircuitBreakers(body, req.auth!.userId, req.ip));
  } catch (err) {
    next(err);
  }
});

app.post("/api/ops/exceptions/:id/resolve", requireAuth, requireOpsOrSandboxRead, async (req, res, next) => {
  try {
    const body = z.object({ resolution: z.string().min(3).max(300) }).parse(req.body);
    res.json(await OpsService.resolveException(req.params.id, body.resolution, req.auth!.userId, req.ip));
  } catch (err) {
    next(err);
  }
});

app.use(errorHandler);

async function boot() {
  const server = app.listen(env.PORT, () => {
    logger.info(`Invisible Web3 v2 API listening on port ${env.PORT}`, {
      chainId: env.CHAIN_ID,
      railMode: env.FIAT_RAIL_MODE,
      usdcMode: env.USDC_MODE,
      embeddedWorker: env.RUN_EMBEDDED_WORKER,
    });
  });

  await EventHub.startPostgresListener();

  let worker: OutboxWorker | undefined;
  let reconciler: SolvencyReconciler | undefined;
  let chainIndexer: ChainEventIndexer | undefined;
  if (env.RUN_EMBEDDED_WORKER) {
    worker = new OutboxWorker();
    worker.start(750);
    reconciler = new SolvencyReconciler();
    reconciler.start(60_000);
    chainIndexer = new ChainEventIndexer();
    chainIndexer.start(30_000);
  }

  const shutdown = async () => {
    logger.info("Shutting down API gracefully...");
    worker?.stop();
    reconciler?.stop();
    chainIndexer?.stop();
    await EventHub.close();
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (require.main === module) {
  boot().catch((err) => {
    logger.error("Fatal boot error", { err: String(err) });
    process.exit(1);
  });
}

export { app };
