import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "http";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { signWebhookPayload } from "../src/utils/crypto";
import type { InMemoryPrisma } from "./helpers/inMemoryPrisma";

const TEST_JWT_SECRET = "test-jwt-secret-1234567890abcdef";
const TEST_WEBHOOK_SECRET = "whsec_integration_test_secret_12345";
const TEST_RZP_SECRET = "rzp_whsec_test_secret_123456789";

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
    executeEscrowRelease: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "aa".repeat(32),
      blockNumber: 7251500n,
      gasPaidWei: 130_000_000_000_000n,
      paymasterUsed: false,
    })),
    executeEscrowRefund: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "bb".repeat(32),
      blockNumber: 7251501n,
      gasPaidWei: 130_000_000_000_000n,
      paymasterUsed: false,
    })),
    readOnChainSolvencyMetrics: vi.fn(async () => ({
      vaultBalanceUsdc: 1_000_000_000000n,
      escrowBalanceUsdc: 0n,
      paymasterEthWei: 350_000_000_000_000_000n,
      remainingOutflowUsdc: 50_000_000000n,
      totalSponsoredOps: 5n,
      simulated: true,
    })),
  };
});

let server: http.Server;
let baseUrl: string;

function makeToken(payload: { sub: string; role?: "USER" | "OPS_ADMIN"; isSandbox?: boolean; ws?: string }) {
  return jwt.sign(
    {
      sub: payload.sub,
      role: payload.role ?? "USER",
      isSandbox: payload.isSandbox ?? false,
      ws: payload.ws,
    },
    TEST_JWT_SECRET,
    { expiresIn: "15m" }
  );
}

describe("HTTP API security, Idempotency-Key, cross-workspace isolation & HMAC webhooks", () => {
  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET;
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = TEST_WEBHOOK_SECRET;
    process.env.RAZORPAYX_WEBHOOK_SECRET = TEST_RZP_SECRET;
    process.env.FIAT_RAIL_MODE = "sandbox";
    process.env.SANDBOX_DEMO_ENABLED = "true";
    process.env.RUN_EMBEDDED_WORKER = "false";

    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
    mockDb = (await import("../src/db/prisma")).prisma as unknown as InMemoryPrisma;
    const { app } = await import("../src/server");

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  beforeEach(async () => {
    mockDb.reset();
    process.env.FIAT_RAIL_MODE = "sandbox";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
  });

  it("serves /healthz and /readyz (returning 503 when DB check fails)", async () => {
    const h = await fetch(`${baseUrl}/healthz`);
    expect(h.status).toBe(200);
    expect((await h.json()).ok).toBe(true);

    const rOk = await fetch(`${baseUrl}/readyz`);
    expect(rOk.status).toBe(200);
    expect((await rOk.json()).db).toBe("connected");

    mockDb.failNextRaw = true;
    const rFail = await fetch(`${baseUrl}/readyz`);
    expect(rFail.status).toBe(503);
    expect((await rFail.json()).ok).toBe(false);
  });

  it("returns 401 on missing, tampered, or expired JWT across protected routes", async () => {
    const protectedEndpoints: Array<[string, string]> = [
      ["GET", "/api/dashboard/overview"],
      ["POST", "/api/intents/onramp"],
      ["POST", "/api/intents/offramp"],
      ["POST", "/api/intents/transfer"],
      ["POST", "/api/invoices"],
      ["POST", "/api/agents"],
      ["POST", "/api/credentials/claim"],
      ["GET", "/api/ops/overview"],
    ];

    for (const [method, path] of protectedEndpoints) {
      const r1 = await fetch(`${baseUrl}${path}`, { method });
      expect(r1.status, `${method} ${path} (no auth)`).toBe(401);

      const r2 = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: "Bearer not-a-valid.jwt.token" },
      });
      expect(r2.status, `${method} ${path} (invalid jwt)`).toBe(401);
    }

    const expired = jwt.sign({ sub: "u1", role: "USER" }, TEST_JWT_SECRET, { expiresIn: -10 });
    const rExp = await fetch(`${baseUrl}/api/dashboard/overview`, {
      headers: { Authorization: `Bearer ${expired}` },
    });
    expect(rExp.status).toBe(401);

    // ?token= query auth must NOT work on regular JSON routes (SSE /events only)
    const valid = makeToken({ sub: "u1" });
    const rQuery = await fetch(`${baseUrl}/api/dashboard/overview?token=${valid}`);
    expect(rQuery.status).toBe(401);
  });

  it("returns 400 for missing or short Idempotency-Key on onramp, offramp, and transfer", async () => {
    const launch = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    expect(launch.status).toBe(201);
    const { accessToken } = await launch.json();

    const routes: Array<{ path: string; body: Record<string, unknown> }> = [
      { path: "/api/intents/onramp", body: { amountInr: "500.00" } },
      { path: "/api/intents/offramp", body: { amountUsdc: "10.00", destinationVpa: "user@okicici" } },
      { path: "/api/intents/transfer", body: { recipient: "nobody@iw3", amountUsdc: "5.00" } },
    ];

    for (const route of routes) {
      // Missing header
      const rMissing = await fetch(`${baseUrl}${route.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(route.body),
      });
      expect(rMissing.status, `${route.path} missing key`).toBe(400);

      // Too short (< 8 chars)
      const rShort = await fetch(`${baseUrl}${route.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Idempotency-Key": "abc123",
        },
        body: JSON.stringify(route.body),
      });
      expect(rShort.status, `${route.path} short key`).toBe(400);

      // Too long (> 128 chars)
      const rLong = await fetch(`${baseUrl}${route.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "Idempotency-Key": "k".repeat(129),
        },
        body: JSON.stringify(route.body),
      });
      expect(rLong.status, `${route.path} long key`).toBe(400);
    }
  });

  it("blocks cross-workspace sandbox access and enforces RBAC on /api/ops/*", async () => {
    const resA = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const resB = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);

    const setCookieA = resA.headers.get("set-cookie") || "";
    expect(setCookieA).toMatch(/iw3_rt=/);
    expect(setCookieA).toMatch(/HttpOnly/i);
    expect(setCookieA).toMatch(/Path=\/api\/auth/i);

    const wsA = await resA.json();
    const wsB = await resB.json();

    // 1. Cross-workspace persona switch blocked
    const rSwitch = await fetch(`${baseUrl}/api/auth/sandbox/switch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsA.accessToken}`,
      },
      body: JSON.stringify({ targetUserId: wsB.user.id }),
    });
    expect(rSwitch.status).toBeGreaterThanOrEqual(400);
    expect(rSwitch.status).toBeLessThan(500);

    // 2. Cross-workspace intent X-Ray trace blocked (403)
    const bIntent = await mockDb.paymentIntent.findFirst({ where: { userId: wsB.user.id } });
    const rXray = await fetch(`${baseUrl}/api/intents/${bIntent.id}/xray`, {
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rXray.status).toBe(403);

    // 3. Cross-workspace invoice release blocked (403)
    const bInvoice = await mockDb.invoice.findFirst({ where: { payeeUserId: wsB.user.id } });
    await mockDb.invoice.update({ where: { id: bInvoice.id }, data: { status: "FUNDED" } });
    const rRelease = await fetch(`${baseUrl}/api/invoices/${bInvoice.id}/release`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rRelease.status).toBe(403);

    // 4. Cross-workspace agent revoke blocked (404)
    const bAgent = await mockDb.aIAgent.findFirst({ where: { userId: wsB.user.id } });
    const rRevoke = await fetch(`${baseUrl}/api/agents/${bAgent.id}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rRevoke.status).toBe(404);

    // 5. Sandbox user gets read-only GET /api/ops/overview (200) but 403 on mutations
    const rOpsGet = await fetch(`${baseUrl}/api/ops/overview`, {
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rOpsGet.status).toBe(200);

    const rOpsPatch = await fetch(`${baseUrl}/api/ops/circuit-breakers`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsA.accessToken}`,
      },
      body: JSON.stringify({ onrampPaused: true }),
    });
    expect(rOpsPatch.status).toBe(403);

    const rOpsResolve = await fetch(`${baseUrl}/api/ops/exceptions/fake_id/resolve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsA.accessToken}`,
      },
      body: JSON.stringify({ resolution: "Manual fix applied" }),
    });
    expect(rOpsResolve.status).toBe(403);

    // 6. Regular non-sandbox USER cannot even read /api/ops/overview (403)
    const normalToken = makeToken({ sub: "normal_user", role: "USER", isSandbox: false });
    const rNormalOps = await fetch(`${baseUrl}/api/ops/overview`, {
      headers: { Authorization: `Bearer ${normalToken}` },
    });
    expect(rNormalOps.status).toBe(403);

    // 7. OPS_ADMIN CAN mutate circuit breakers and creates AuditLog
    const adminToken = makeToken({ sub: wsA.user.id, role: "OPS_ADMIN", isSandbox: false });
    const rAdminPatch = await fetch(`${baseUrl}/api/ops/circuit-breakers`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ onrampPaused: true }),
    });
    expect(rAdminPatch.status).toBe(200);
    expect((await rAdminPatch.json()).onrampPaused).toBe(true);
    expect(await mockDb.auditLog.count({ where: { action: "CIRCUIT_BREAKER_UPDATED" } })).toBe(1);
  });

  it("enforces HMAC webhook security, raw body integrity, replay window, and duplicate dedupe over real HTTP", async () => {
    const launch = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const { accessToken, user } = await launch.json();

    // Initiate an on-ramp intent
    const initRes = await fetch(`${baseUrl}/api/intents/onramp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "Idempotency-Key": "idem_webhook_test_001",
      },
      body: JSON.stringify({ amountInr: "8450.00" }),
    });
    expect(initRes.status).toBe(201);
    const { intent } = await initRes.json();
    const expectedNetUsdc = BigInt(intent.cryptoAmountUsdc);

    const payloadObj = {
      eventId: "evt_bank_settled_replay_001",
      eventType: "BANK_SETTLED",
      providerRef: intent.providerRef,
      intentId: intent.id,
      amountInrPaisa: "845000",
      utrRef: "UTR987654321",
    };
    const rawBody = JSON.stringify(payloadObj);
    const nowTs = Math.floor(Date.now() / 1000).toString();
    const validSig = signWebhookPayload(rawBody, nowTs, TEST_WEBHOOK_SECRET);

    // 1. Missing headers -> 401
    const rMissing = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawBody,
    });
    expect(rMissing.status).toBe(401);

    // 2. Tampered raw body (extra space / modified amount) -> 401
    const tamperedBody = JSON.stringify({ ...payloadObj, amountInrPaisa: "99999999" });
    const rTampered = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": nowTs,
        "x-iw3-signature": validSig,
      },
      body: tamperedBody,
    });
    expect(rTampered.status).toBe(401);

    // 3. Stale timestamp (> 5 minutes old) -> 401
    const staleTs = (Math.floor(Date.now() / 1000) - 360).toString();
    const staleSig = signWebhookPayload(rawBody, staleTs, TEST_WEBHOOK_SECRET);
    const rStale = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": staleTs,
        "x-iw3-signature": staleSig,
      },
      body: rawBody,
    });
    expect(rStale.status).toBe(401);
    expect((await rStale.json()).error).toMatch(/replay window/i);

    // 4. Future timestamp (> 5 minutes ahead) -> 401
    const futureTs = (Math.floor(Date.now() / 1000) + 360).toString();
    const futureSig = signWebhookPayload(rawBody, futureTs, TEST_WEBHOOK_SECRET);
    const rFuture = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": futureTs,
        "x-iw3-signature": futureSig,
      },
      body: rawBody,
    });
    expect(rFuture.status).toBe(401);

    // 5. Wrong secret -> 401
    const wrongSig = signWebhookPayload(rawBody, nowTs, "wrong_secret_xyz");
    const rWrong = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": nowTs,
        "x-iw3-signature": wrongSig,
      },
      body: rawBody,
    });
    expect(rWrong.status).toBe(401);

    // Rejections recorded in WebhookReceipt; intent still INITIATED
    expect(await mockDb.webhookReceipt.count({ where: { status: "REJECTED_SIGNATURE" } })).toBe(5);
    expect((await mockDb.paymentIntent.findUnique({ where: { id: intent.id } })).status).toBe(
      "INITIATED"
    );

    // 6. Valid HMAC -> 200 PROCESSED
    const rOk = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": nowTs,
        "x-iw3-signature": validSig,
      },
      body: rawBody,
    });
    expect(rOk.status).toBe(200);
    const okJson = await rOk.json();
    expect(okJson.ok).toBe(true);
    expect(okJson.status).toBe("PROCESSED");

    const afterFirst = await mockDb.ledgerAccount.findUnique({
      where: { code: `user:${user.id}:usdc:pending` },
    });
    expect(afterFirst.cachedBalance).toBe(expectedNetUsdc);

    // 7. Duplicate externalEventId replay -> 200 status=DUPLICATE & ZERO double-credit!
    const rDup = await fetch(`${baseUrl}/api/webhooks/fiat/sandbox`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-iw3-timestamp": nowTs,
        "x-iw3-signature": validSig,
      },
      body: rawBody,
    });
    expect(rDup.status).toBe(200);
    const dupJson = await rDup.json();
    expect(dupJson.ok).toBe(true);
    expect(dupJson.status).toBe("DUPLICATE");

    const afterDup = await mockDb.ledgerAccount.findUnique({
      where: { code: `user:${user.id}:usdc:pending` },
    });
    expect(afterDup.cachedBalance).toBe(expectedNetUsdc);
    expect(await mockDb.journalEntry.count({ where: { entryType: "ONRAMP_FIAT_SETTLED" } })).toBe(1);
    expect(
      await mockDb.intentTimelineEvent.count({
        where: { intentId: intent.id, stage: "WEBHOOK_DEDUPED" },
      })
    ).toBe(1);
  });

  it("verifies RazorpayX raw HMAC signatures and maps payout.reversed to compensating refund saga", async () => {
    const launch = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const { user } = await launch.json();

    const wdIntent = await mockDb.paymentIntent.create({
      data: {
        id: "int_rzp_wd_1",
        idempotencyKey: "idem_rzp_wd_1",
        userId: user.id,
        kind: "OFFRAMP",
        status: "ONCHAIN_CONFIRMED",
        cryptoAmountUsdc: 50_000000n,
        feeUsdc: 500000n,
        providerName: "razorpayx",
        providerRef: "pout_ref_001",
      },
    });

    process.env.FIAT_RAIL_MODE = "razorpayx";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();

    const body = JSON.stringify({
      event: "payout.reversed",
      payload: {
        payout: {
          entity: {
            id: "pout_123",
            reference_id: "pout_ref_001",
            amount: 420000,
            failure_reason: "IMPS bank down",
          },
        },
      },
    });
    const goodSig = crypto.createHmac("sha256", TEST_RZP_SECRET).update(body).digest("hex");

    const rBad = await fetch(`${baseUrl}/api/webhooks/fiat/razorpayx`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": "deadbeef",
        "x-razorpay-event-id": "rzp_evt_1",
      },
      body,
    });
    expect(rBad.status).toBe(401);

    const rOk = await fetch(`${baseUrl}/api/webhooks/fiat/razorpayx`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": goodSig,
        "x-razorpay-event-id": "rzp_evt_1",
      },
      body,
    });
    expect(rOk.status).toBe(200);
    expect((await rOk.json()).status).toBe("PROCESSED");

    const updated = await mockDb.paymentIntent.findUnique({ where: { id: wdIntent.id } });
    expect(updated.status).toBe("COMPENSATING");
    const refundOutbox = await mockDb.outboxEvent.findFirst({
      where: { eventType: "REFUND_WITHDRAWAL", intentId: wdIntent.id },
    });
    expect(refundOutbox).toBeTruthy();
  });
});
