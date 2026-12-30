import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import jwt from "jsonwebtoken";
import { ethers } from "ethers";
import { computeGasInrPaisa } from "../src/utils/money";
import { canClientReceiveEvent, EventHub } from "../src/modules/sse/EventHub";
import {
  ChainEventIndexer,
  INDEXER_CHUNK_SIZE,
  INDEXER_CONFIRMATION_LAG,
  INDEXED_EVENTS,
} from "../src/modules/indexer/ChainIndexer";
import { computeReceiptLedgerTotals } from "../src/modules/intents/IntentService";
import type { InMemoryPrisma } from "./helpers/inMemoryPrisma";

const TEST_JWT_SECRET = "test-jwt-secret-1234567890abcdef";

vi.mock("../src/db/prisma", async () => {
  const { InMemoryPrisma: Impl } = await import("./helpers/inMemoryPrisma");
  return { prisma: new Impl() };
});

const mockSolvency = vi.hoisted(() => ({
  paymasterEthWei: 350_000_000_000_000_000n,
}));

vi.mock("../src/modules/aa/BundlerClient", async () => {
  const actual = await vi.importActual<any>("../src/modules/aa/BundlerClient");
  return {
    ...actual,
    computeSmartWalletAddress: vi.fn(async (owner: string) => owner),
    signCredentialMintPermit: vi.fn(async () => "0xsig_mock_permit"),
    executeEscrowRelease: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "aa".repeat(32),
      blockNumber: 7253000n,
      gasPaidWei: 130_000_000_000_000n,
      paymasterUsed: false,
    })),
    executeEscrowRefund: vi.fn(async () => ({
      simulated: true,
      txHash: "0x" + "bb".repeat(32),
      blockNumber: 7253001n,
      gasPaidWei: 130_000_000_000_000n,
      paymasterUsed: false,
    })),
    readOnChainSolvencyMetrics: vi.fn(async () => ({
      vaultBalanceUsdc: 1_000_000_000000n,
      escrowBalanceUsdc: 250_000000n,
      paymasterEthWei: mockSolvency.paymasterEthWei,
      remainingOutflowUsdc: 50_000_000000n,
      totalSponsoredOps: 12n,
      simulated: true,
    })),
  };
});

let mockDb: InMemoryPrisma;
let server: http.Server;
let baseUrl: string;
let serverEventHub: typeof EventHub;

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

describe("computeGasInrPaisa exact BigInt math", () => {
  it("computes exact paisa values without floating-point drift", () => {
    expect(computeGasInrPaisa(0n, 250_000)).toBe(0n);
    expect(computeGasInrPaisa(ethers.parseEther("1"), 250_000)).toBe(25_000_000n);
    expect(computeGasInrPaisa(ethers.parseEther("0.00017"), 250_000)).toBe(4250n); // ₹42.50
    expect(computeGasInrPaisa(ethers.parseEther("0.00018"), 250_000)).toBe(4500n); // ₹45.00
    expect(computeGasInrPaisa(ethers.parseEther("0.00014"), 250_000)).toBe(3500n); // ₹35.00
    // Fractional rate: 1 ETH @ ₹251,234.5678 = 25,123,456.78 paisa -> floored to 25123456n
    expect(computeGasInrPaisa(ethers.parseEther("1"), 251234.5678)).toBe(25_123_456n);
  });

  it("rejects negative wei or non-positive INR/ETH rates", () => {
    expect(() => computeGasInrPaisa(-1n, 250_000)).toThrow(/negative/i);
    expect(() => computeGasInrPaisa(100n, 0)).toThrow(/positive/i);
    expect(() => computeGasInrPaisa(100n, -100)).toThrow(/positive/i);
  });
});

describe("Cross-origin cookie configuration (Vercel <-> Railway)", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("defaults COOKIE_SAME_SITE to none with secure:true in production", async () => {
    vi.resetModules();
    process.env.NODE_ENV = "production";
    process.env.JWT_ACCESS_SECRET = "prod-jwt-secret-1234567890abcdef";
    process.env.OTP_PEPPER = "prod-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "prod-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "prod-webhook-hmac-secret-123456";
    delete process.env.COOKIE_SAME_SITE;

    const { getEnv, getRefreshCookieOptions, resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
    expect(getEnv().COOKIE_SAME_SITE).toBe("none");
    expect(getRefreshCookieOptions()).toMatchObject({
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/api/auth",
    });
  });

  it("defaults to lax in non-production and forces secure:true whenever COOKIE_SAME_SITE=none", async () => {
    vi.resetModules();
    process.env.NODE_ENV = "development";
    process.env.JWT_ACCESS_SECRET = "dev-jwt-secret-1234567890abcdef";
    process.env.OTP_PEPPER = "dev-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "dev-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "dev-webhook-hmac-secret-123456";
    delete process.env.COOKIE_SAME_SITE;

    const envMod = await import("../src/config/env");
    envMod.resetEnvCache();
    expect(envMod.getEnv().COOKIE_SAME_SITE).toBe("lax");
    expect(envMod.getRefreshCookieOptions().secure).toBe(false);

    process.env.COOKIE_SAME_SITE = "none";
    envMod.resetEnvCache();
    expect(envMod.getRefreshCookieOptions()).toMatchObject({
      sameSite: "none",
      secure: true,
    });
  });
});

describe("EventHub publicSlug isolation & ChainEventIndexer offline safety", () => {
  it("strictly isolates publicSlug SSE clients from private user/ops/other-slug events", () => {
    const pubClient = { publicSlug: "inv-abc" };
    expect(
      canClientReceiveEvent(pubClient, { type: "invoice.updated", publicSlug: "inv-abc" })
    ).toBe(true);
    expect(
      canClientReceiveEvent(pubClient, { type: "invoice.updated", publicSlug: "inv-other" })
    ).toBe(false);
    expect(
      canClientReceiveEvent(pubClient, { type: "ledger.updated", userId: "u1", publicSlug: "inv-abc" })
    ).toBe(false);
    expect(
      canClientReceiveEvent(pubClient, { type: "intent.updated", userId: "u1" })
    ).toBe(false);
    expect(
      canClientReceiveEvent(pubClient, { type: "ops.exception" })
    ).toBe(false);

    // Authenticated private client rules
    const privClient = { userId: "u1", role: "USER", workspaceId: "ws1" };
    expect(canClientReceiveEvent(privClient, { type: "intent.updated", userId: "u1" })).toBe(true);
    expect(canClientReceiveEvent(privClient, { type: "intent.updated", userId: "u2" })).toBe(false);
    expect(canClientReceiveEvent(privClient, { type: "intent.updated", userId: "u2", workspaceId: "ws1" })).toBe(true);
    expect(canClientReceiveEvent({ userId: "admin", role: "OPS_ADMIN" }, { type: "intent.updated", userId: "u2" })).toBe(true);
  });

  it("skips ChainEventIndexer cleanly when contract addresses are unconfigured", async () => {
    expect(INDEXER_CHUNK_SIZE).toBe(500n);
    expect(INDEXER_CONFIRMATION_LAG).toBe(2n);
    expect(INDEXED_EVENTS).toEqual(
      expect.arrayContaining([
        "DepositDispensed",
        "WithdrawalReceived",
        "WithdrawalRefunded",
        "EscrowFundedFromVault",
        "InvoiceFunded",
        "InvoiceReleased",
        "InvoiceRefunded",
        "UserOpSponsored",
        "CredentialIssued",
      ])
    );
    const indexer = new ChainEventIndexer();
    const res = await indexer.runOnce();
    expect(res).toEqual({ skipped: true, processedLogs: 0, driftExceptions: 0 });
  });
});

describe("v2 HTTP endpoints: invoices lifecycle, public SSE, receipts, ops webhooks & sandbox reset", () => {
  beforeAll(async () => {
    vi.resetModules();
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET;
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "test-webhook-hmac-secret-123456";
    process.env.SANDBOX_DEMO_ENABLED = "true";
    process.env.RUN_EMBEDDED_WORKER = "false";
    process.env.COOKIE_SAME_SITE = "none";

    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
    mockDb = (await import("../src/db/prisma")).prisma as unknown as InMemoryPrisma;
    serverEventHub = (await import("../src/modules/sse/EventHub")).EventHub;
    const { app } = await import("../src/server");

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  beforeEach(() => {
    mockDb.reset();
    mockSolvency.paymasterEthWei = 350_000_000_000_000_000n;
  });

  it("sets SameSite=None; Secure; HttpOnly cookie when COOKIE_SAME_SITE=none and mirrors on logout", async () => {
    const r = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    expect(r.status).toBe(201);
    const cookie = r.headers.get("set-cookie") || "";
    expect(cookie).toMatch(/SameSite=None/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\/api\/auth/i);

    const out = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST" });
    expect(out.status).toBe(200);
    const clearCookie = out.headers.get("set-cookie") || "";
    expect(clearCookie).toMatch(/iw3_rt=;/);
    expect(clearCookie).toMatch(/SameSite=None/i);
    expect(clearCookie).toMatch(/Secure/i);
  });

  it("handles full invoice lifecycle: record-wallet-fund -> deliver -> dispute -> refund with RBAC", async () => {
    const resA = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const wsA = await resA.json();
    const resB = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const wsB = await resB.json();

    const inv = await mockDb.invoice.findFirst({ where: { payeeUserId: wsA.user.id } });
    const txHash = "0x" + "de".repeat(32);

    // 1. Malformed txHash rejected (400)
    const rBadHash = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash: "0x1234" }),
    });
    expect(rBadHash.status).toBe(400);

    // 2. Valid record-wallet-fund transitions OPEN -> FUNDED (DIRECT_WALLET)
    const rFund = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash, payerAddress: "0x" + "12".repeat(20) }),
    });
    expect(rFund.status).toBe(200);
    const fundJson = await rFund.json();
    expect(fundJson.ok).toBe(true);
    expect(fundJson.duplicate).toBe(false);
    expect(fundJson.invoice.status).toBe("FUNDED");
    expect(fundJson.invoice.fundingRail).toBe("DIRECT_WALLET");

    // Duplicate same txHash absorbed idempotently
    const rFundDup = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    expect(rFundDup.status).toBe(200);
    expect((await rFundDup.json()).duplicate).toBe(true);

    // Different txHash after funded returns 409
    const rFundConflict = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash: "0x" + "ef".repeat(32) }),
    });
    expect(rFundConflict.status).toBe(409);

    // 3. Deliver: cross-workspace blocked (403); payee succeeds -> DELIVERED
    const rDelivForbidden = await fetch(`${baseUrl}/api/invoices/${inv.id}/deliver`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsB.accessToken}` },
    });
    expect(rDelivForbidden.status).toBe(403);

    const rDeliv = await fetch(`${baseUrl}/api/invoices/${inv.id}/deliver`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rDeliv.status).toBe(200);
    expect((await rDeliv.json()).invoice.status).toBe("DELIVERED");

    // 4. Dispute: cross-workspace blocked (403); short reason 400; payee succeeds -> DISPUTED + OpsException
    const rDispForbidden = await fetch(`${baseUrl}/api/invoices/${inv.id}/dispute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsB.accessToken}`,
      },
      body: JSON.stringify({ reason: "Scope not delivered" }),
    });
    expect(rDispForbidden.status).toBe(403);

    const rDispShort = await fetch(`${baseUrl}/api/invoices/${inv.id}/dispute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsA.accessToken}`,
      },
      body: JSON.stringify({ reason: "x" }),
    });
    expect(rDispShort.status).toBe(400);

    const rDisp = await fetch(`${baseUrl}/api/invoices/${inv.id}/dispute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsA.accessToken}`,
      },
      body: JSON.stringify({ reason: "Deliverable revision requested" }),
    });
    expect(rDisp.status).toBe(200);
    expect((await rDisp.json()).invoice.status).toBe("DISPUTED");
    expect(await mockDb.opsException.count({ where: { category: "INVOICE_DISPUTED" } })).toBe(1);

    // 5. Refund: cross-workspace sandbox & non-admin user blocked (403); wsA owner succeeds + balanced journal
    const rRefB = await fetch(`${baseUrl}/api/invoices/${inv.id}/refund`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsB.accessToken}` },
    });
    expect(rRefB.status).toBe(403);

    const regularToken = makeToken({ sub: "normal_user", role: "USER", isSandbox: false });
    const rRefNormal = await fetch(`${baseUrl}/api/invoices/${inv.id}/refund`, {
      method: "POST",
      headers: { Authorization: `Bearer ${regularToken}` },
    });
    expect(rRefNormal.status).toBe(403);

    const rRef = await fetch(`${baseUrl}/api/invoices/${inv.id}/refund`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rRef.status).toBe(200);
    const refJson = await rRef.json();
    expect(refJson.ok).toBe(true);
    expect(refJson.invoice.status).toBe("REFUNDED");
    expect(await mockDb.journalEntry.count({ where: { entryType: "INVOICE_ESCROW_REFUNDED" } })).toBe(1);
    expect(await mockDb.auditLog.count({ where: { action: "INVOICE_REFUNDED" } })).toBe(1);

    // Double-refund blocked (409)
    const rRefAgain = await fetch(`${baseUrl}/api/invoices/${inv.id}/refund`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rRefAgain.status).toBe(409);
  });

  it("streams strictly scoped invoice.updated events on GET /api/public/invoices/:slug/events", async () => {
    const res = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const ws = await res.json();
    const inv = await mockDb.invoice.findFirst({ where: { payeeUserId: ws.user.id } });

    // Unknown slug -> 404
    const r404 = await fetch(`${baseUrl}/api/public/invoices/nonexistent-slug/events`);
    expect(r404.status).toBe(404);

    // Connect real SSE stream
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/events`, {
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toMatch(/text\/event-stream/i);
    expect(sseRes.headers.get("x-accel-buffering")).toBe("no");

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const readChunk = async () => decoder.decode((await reader.read()).value || new Uint8Array());

    try {
      const first = await readChunk();
      expect(first).toContain("event: connected");
      expect(first).toContain(inv.slug);

      // Publish private event + different-slug event (MUST be filtered out) + matching event
      await serverEventHub.publish({
        type: "ledger.updated",
        userId: ws.user.id,
        publicSlug: inv.slug,
        data: { secret: "PRIVATE_LEAK_CHECK" },
      });
      await serverEventHub.publish({
        type: "invoice.updated",
        publicSlug: "inv-different",
        data: { secret: "WRONG_SLUG_CHECK" },
      });
      await serverEventHub.publish({
        type: "invoice.updated",
        publicSlug: inv.slug,
        data: { status: "FUNDED" },
      });

      let received = "";
      while (!received.includes('"status":"FUNDED"')) {
        received += await readChunk();
      }
      expect(received).toContain("event: invoice.updated");
      expect(received).toContain('"status":"FUNDED"');
      expect(received).not.toContain("PRIVATE_LEAK_CHECK");
      expect(received).not.toContain("WRONG_SLUG_CHECK");
    } finally {
      await reader.cancel().catch(() => {});
      ac.abort();
    }
  });

  it("serves GET /api/intents/:id/receipt with balanced totals, gas breakdown, and access control", async () => {
    const resA = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const wsA = await resA.json();
    const resB = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const wsB = await resB.json();

    const intent = await mockDb.paymentIntent.findFirst({ where: { userId: wsA.user.id } });
    // Attach a balanced journal entry to this intent
    await mockDb.journalEntry.create({
      data: {
        idempotencyKey: "je_receipt_test",
        intentId: intent.id,
        entryType: "ONRAMP_FIAT_SETTLED",
        description: "Test receipt journal",
        lines: {
          create: [
            { accountId: "acc_fx", direction: "DEBIT", amount: 100_000000n, currency: "USDC" },
            { accountId: "acc_u", direction: "CREDIT", amount: 99_000000n, currency: "USDC" },
            { accountId: "acc_fee", direction: "CREDIT", amount: 1_000000n, currency: "USDC" },
          ],
        },
      },
    });

    const totals = computeReceiptLedgerTotals([
      {
        lines: [
          { currency: "USDC", direction: "DEBIT", amount: 100_000000n },
          { currency: "USDC", direction: "CREDIT", amount: 100_000000n },
          { currency: "INR", direction: "DEBIT", amount: 8450_00n },
          { currency: "INR", direction: "CREDIT", amount: 8450_00n },
        ],
      },
    ]);
    expect(totals.balanced).toBe(true);
    expect(totals.totalDebitUsdc).toBe(100_000000n);
    expect(totals.totalDebitInrPaisa).toBe(8450_00n);

    // Other user blocked (403)
    const r403 = await fetch(`${baseUrl}/api/intents/${intent.id}/receipt`, {
      headers: { Authorization: `Bearer ${wsB.accessToken}` },
    });
    expect(r403.status).toBe(403);

    // Owner gets structured receipt (200)
    const rOk = await fetch(`${baseUrl}/api/intents/${intent.id}/receipt`, {
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rOk.status).toBe(200);
    const receipt = await rOk.json();
    expect(receipt.receiptId).toBe(`RCPT-${intent.id.toUpperCase()}`);
    expect(receipt.onChain.etherscanUrl).toMatch(/^https:\/\/sepolia\.etherscan\.io\/tx\/0x/);
    expect(receipt.gasBreakdown.userPaidInr).toBe("0.00");
    expect(receipt.ledgerTotals.balanced).toBe(true);
    expect(receipt.ledgerTotals.totalDebitUsdc).toBe("100000000");
    expect(receipt.ledgerTotals.totalCreditUsdc).toBe("100000000");

    // OPS_ADMIN also permitted
    const adminToken = makeToken({ sub: "ops_admin_1", role: "OPS_ADMIN" });
    const rAdmin = await fetch(`${baseUrl}/api/intents/${intent.id}/receipt`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(rAdmin.status).toBe(200);
  });

  it("paginates GET /api/ops/webhooks and surfaces paymasterLowEthAlert + history in /api/ops/overview", async () => {
    const res = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const ws = await res.json();

    for (let i = 0; i < 5; i++) {
      await mockDb.webhookReceipt.create({
        data: {
          provider: i % 2 === 0 ? "sandbox" : "razorpayx",
          externalEventId: `evt_page_${i}`,
          signatureValid: i < 4,
          eventType: "BANK_SETTLED",
          payload: {},
          status: i < 4 ? "PROCESSED" : "REJECTED_SIGNATURE",
        },
      });
    }
    await mockDb.solvencySnapshot.create({
      data: {
        vaultBalanceUsdc: 1_000_000_000000n,
        escrowBalanceUsdc: 0n,
        ledgerLiabilityUsdc: 1625_000000n,
        reserveRatioBps: 6153846,
        paymasterEthWei: 350_000_000_000_000_000n,
        isSolvent: true,
      },
    });

    // Regular non-sandbox USER blocked (403)
    const normalToken = makeToken({ sub: "u_plain", role: "USER", isSandbox: false });
    expect(
      (await fetch(`${baseUrl}/api/ops/webhooks`, { headers: { Authorization: `Bearer ${normalToken}` } })).status
    ).toBe(403);

    // Pagination + filter
    const rPage = await fetch(`${baseUrl}/api/ops/webhooks?page=1&limit=2&provider=sandbox`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    expect(rPage.status).toBe(200);
    const pJson = await rPage.json();
    expect(pJson.items).toHaveLength(2);
    expect(pJson.pagination).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });

    // Low ETH alert = false when 0.35 ETH
    const rOvOk = await fetch(`${baseUrl}/api/ops/overview`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    const ovOk = await rOvOk.json();
    expect(ovOk.paymasterLowEthAlert).toBe(false);
    expect(ovOk.webhookReceipts).toHaveLength(5);
    expect(ovOk.solvencyHistory).toHaveLength(1);

    // Low ETH alert = true when < 0.05 ETH
    mockSolvency.paymasterEthWei = ethers.parseEther("0.049");
    const rOvLow = await fetch(`${baseUrl}/api/ops/overview`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    const ovLow = await rOvLow.json();
    expect(ovLow.paymasterLowEthAlert).toBe(true);
    expect(ovLow.paymaster.lowEthAlert).toBe(true);
  });

  it("resets only the caller's sandbox workspace via POST /api/auth/sandbox/reset", async () => {
    const resA = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const wsA = await resA.json();
    const resB = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const wsB = await resB.json();

    // Non-sandbox user rejected (403)
    const normalToken = makeToken({ sub: "normal_user", role: "USER", isSandbox: false });
    const r403 = await fetch(`${baseUrl}/api/auth/sandbox/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${normalToken}` },
    });
    expect(r403.status).toBe(403);

    // Mutate wsA state (create extra invoice)
    const invRes = await fetch(`${baseUrl}/api/invoices`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${wsA.accessToken}`,
      },
      body: JSON.stringify({
        title: "Temporary Extra Invoice",
        description: "Should vanish on reset",
        clientName: "Test Client",
        clientEmail: "c@example.com",
        amountUsdc: "50.00",
      }),
    });
    expect(invRes.status).toBe(201);
    expect(await mockDb.invoice.count({ where: { payeeUserId: wsA.user.id } })).toBe(2);

    // Reset wsA
    const rReset = await fetch(`${baseUrl}/api/auth/sandbox/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rReset.status).toBe(200);
    const resetJson = await rReset.json();
    expect(resetJson.workspaceId).toBe(wsA.workspaceId);
    expect(resetJson.user.id).not.toBe(wsA.user.id);
    // Fresh workspace has exactly 1 seeded invoice; old wsA users wiped
    expect(await mockDb.invoice.count({ where: { payeeUserId: resetJson.user.id } })).toBe(1);
    expect(await mockDb.user.findUnique({ where: { id: wsA.user.id } })).toBeNull();
    // Workspace B is completely untouched!
    expect(await mockDb.user.findUnique({ where: { id: wsB.user.id } })).not.toBeNull();
    expect(await mockDb.invoice.count({ where: { payeeUserId: wsB.user.id } })).toBe(1);
  });
});
