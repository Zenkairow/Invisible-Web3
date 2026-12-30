import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import http from "http";
import jwt from "jsonwebtoken";
import { ethers } from "ethers";
import {
  FX_CACHE_TTL_MS,
  getFxRates,
  resetFxCache,
} from "../src/modules/fx/FxPriceService";
import { escapeCsvCell, buildCsv } from "../src/utils/csv";
import { INVOICE_ESCROW_ABI } from "../src/modules/aa/abis";
import type { InMemoryPrisma } from "./helpers/inMemoryPrisma";

const TEST_JWT_SECRET = "test-jwt-secret-1234567890abcdef";

vi.mock("../src/db/prisma", async () => {
  const { InMemoryPrisma: Impl } = await import("./helpers/inMemoryPrisma");
  return { prisma: new Impl() };
});

const mockProviderState = vi.hoisted(() => ({
  getTransactionReceipt: vi.fn(),
}));

vi.mock("../src/utils/provider", () => ({
  getSepoliaProvider: () => ({
    getTransactionReceipt: mockProviderState.getTransactionReceipt,
  }),
  getSingleJsonRpcProvider: () => ({
    getTransactionReceipt: mockProviderState.getTransactionReceipt,
  }),
}));

vi.mock("../src/modules/aa/BundlerClient", async () => {
  const actual = await vi.importActual<any>("../src/modules/aa/BundlerClient");
  return {
    ...actual,
    computeSmartWalletAddress: vi.fn(async (owner: string) => owner),
    signCredentialMintPermit: vi.fn(async () => "0xsig_mock_permit"),
    readOnChainSolvencyMetrics: vi.fn(async () => ({
      vaultBalanceUsdc: 1_000_000_000000n,
      escrowBalanceUsdc: 0n,
      paymasterEthWei: 350_000_000_000_000_000n,
      remainingOutflowUsdc: 50_000_000000n,
      totalSponsoredOps: 3n,
      simulated: true,
    })),
  };
});

let mockDb: InMemoryPrisma;
let server: http.Server;
let baseUrl: string;

function makeToken(payload: {
  sub: string;
  role?: "USER" | "OPS_ADMIN";
  isSandbox?: boolean;
  ws?: string;
}) {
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

describe("FxPriceService (cache TTL, fallback, test-mode guard)", () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    resetFxCache();
    process.env = { ...originalEnv };
    process.env.NODE_ENV = "test";
    process.env.DEFAULT_INR_PER_USDC = "84.5";
    process.env.DEFAULT_INR_PER_ETH = "250000";
    process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET;
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "test-webhook-hmac-secret-123456";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetFxCache();
  });

  it("disables live HTTP fetch in NODE_ENV=test unless forceLive is set", async () => {
    const fetchSpy = vi.fn();
    const res = await getFxRates({ fetchImpl: fetchSpy as any, nowMs: 1_000_000 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res).toEqual({
      inrPerUsdc: 84.5,
      inrPerEth: 250000,
      source: "fallback",
      updatedAt: new Date(1_000_000).toISOString(),
    });
  });

  it("caches live CoinGecko rates inside 5-min TTL and refetches after expiry", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ethereum: { inr: 265000 }, "usd-coin": { inr: 85.2 } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ethereum: { inr: 270000 }, "usd-coin": { inr: 86.0 } }),
      });

    const t0 = 1_700_000_000_000;
    const first = await getFxRates({ forceLive: true, fetchImpl: fetchSpy as any, nowMs: t0 });
    expect(first.source).toBe("live");
    expect(first.inrPerEth).toBe(265000);
    expect(first.inrPerUsdc).toBe(85.2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Within TTL (not forced) -> returns cached entry without calling fetch again
    const cached = await getFxRates({ fetchImpl: fetchSpy as any, nowMs: t0 + FX_CACHE_TTL_MS - 1 });
    expect(cached).toEqual(first);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // After TTL expiry (simulate non-test env so normal fetch runs)
    process.env.NODE_ENV = "production";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();

    const refreshed = await getFxRates({ fetchImpl: fetchSpy as any, nowMs: t0 + FX_CACHE_TTL_MS + 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(refreshed.source).toBe("live");
    expect(refreshed.inrPerEth).toBe(270000);
    expect(refreshed.inrPerUsdc).toBe(86.0);
  });

  it("falls back gracefully on HTTP errors, malformed payloads, and network exceptions", async () => {
    const errRes = await getFxRates({
      forceLive: true,
      fetchImpl: (async () => ({ ok: false, status: 503 })) as any,
    });
    expect(errRes.source).toBe("fallback");
    expect(errRes.inrPerUsdc).toBe(84.5);

    const badPayload = await getFxRates({
      forceLive: true,
      fetchImpl: (async () => ({
        ok: true,
        json: async () => ({ ethereum: { inr: -5 }, "usd-coin": { inr: "NaN" } }),
      })) as any,
    });
    expect(badPayload.source).toBe("fallback");

    const networkErr = await getFxRates({
      forceLive: true,
      fetchImpl: (async () => {
        throw new Error("ECONNRESET");
      }) as any,
    });
    expect(networkErr.source).toBe("fallback");
    expect(networkErr.inrPerEth).toBe(250000);
  });
});

describe("CSV escaping & formula-injection neutralization", () => {
  it("quotes RFC-4180 delimiters and neutralizes all 6 formula-injection prefixes", () => {
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(undefined)).toBe("");
    expect(escapeCsvCell(123456n)).toBe("123456");
    expect(escapeCsvCell(new Date("2026-12-30T00:00:00.000Z"))).toBe("2026-12-30T00:00:00.000Z");
    expect(escapeCsvCell({ k: 10n })).toBe('"{""k"":""10""}"');

    // RFC-4180 quoting
    expect(escapeCsvCell('hello, "world"')).toBe('"hello, ""world"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');

    // Formula injection neutralization (=, +, -, @, \t, \r)
    expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(escapeCsvCell("+1+1")).toBe("'+1+1");
    expect(escapeCsvCell("-2+3")).toBe("'-2+3");
    expect(escapeCsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(escapeCsvCell("\t=1+1")).toBe("'\t=1+1");
    expect(escapeCsvCell("\r=1+1")).toBe('"\'\r=1+1"');

    const csv = buildCsv(["a", "b"], [["=1+1", "ok,yes"]]);
    expect(csv).toBe('a,b\r\n\'=1+1,"ok,yes"\r\n');
  });
});

describe("Phase 23 HTTP endpoints: CSV exports, profile, surgical reset, simulate-pay, 403 switch & RPC gating", () => {
  beforeAll(async () => {
    vi.resetModules();
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET;
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "test-webhook-hmac-secret-123456";
    process.env.SANDBOX_DEMO_ENABLED = "true";
    process.env.RUN_EMBEDDED_WORKER = "false";
    delete process.env.INVOICE_ESCROW_ADDRESS;
    delete process.env.CREDENTIAL_REGISTRY_ADDRESS;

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
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  beforeEach(async () => {
    mockDb.reset();
    mockProviderState.getTransactionReceipt.mockReset();
    process.env.SANDBOX_DEMO_ENABLED = "true";
    delete process.env.INVOICE_ESCROW_ADDRESS;
    delete process.env.CREDENTIAL_REGISTRY_ADDRESS;
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
  });

  it("exports formula-safe audit.csv and ledger.csv with strict RBAC", async () => {
    const res = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const ws = await res.json();

    // Inject malicious formula strings into AuditLog + JournalEntry description
    await mockDb.auditLog.create({
      data: {
        actorId: ws.user.id,
        action: "=HYPERLINK(\"http://evil\")",
        targetType: "SYSTEM",
        targetId: "@target",
        details: { note: "+1+1" },
      },
    });
    const ledgerAcc = await mockDb.ledgerAccount.findFirst({ where: { ownerUserId: ws.user.id } });
    await mockDb.journalEntry.create({
      data: {
        idempotencyKey: "je_csv_test",
        entryType: "TEST_EXPORT",
        description: "=SUM(1,2)",
        lines: {
          create: [
            { accountId: ledgerAcc.id, direction: "CREDIT", amount: 5_000000n, currency: "USDC" },
          ],
        },
      },
    });

    // Unauthenticated -> 401
    expect((await fetch(`${baseUrl}/api/ops/export/audit.csv`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/ops/export/ledger.csv`)).status).toBe(401);

    // Regular non-sandbox USER -> 403
    const userToken = makeToken({ sub: "u_plain", role: "USER", isSandbox: false });
    expect(
      (await fetch(`${baseUrl}/api/ops/export/audit.csv`, { headers: { Authorization: `Bearer ${userToken}` } })).status
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/ops/export/ledger.csv`, { headers: { Authorization: `Bearer ${userToken}` } })).status
    ).toBe(403);

    // Sandbox read -> 200 CSV with nosniff & formula prefix neutralized
    const rAudit = await fetch(`${baseUrl}/api/ops/export/audit.csv`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    expect(rAudit.status).toBe(200);
    expect(rAudit.headers.get("content-type")).toMatch(/text\/csv/i);
    expect(rAudit.headers.get("x-content-type-options")).toBe("nosniff");
    expect(rAudit.headers.get("content-disposition")).toContain('audit-log.csv');
    const auditBody = await rAudit.text();
    expect(auditBody).toContain("'=HYPERLINK");
    expect(auditBody).toContain("'@target");

    const adminToken = makeToken({ sub: "ops_admin_1", role: "OPS_ADMIN" });
    const rLedger = await fetch(`${baseUrl}/api/ops/export/ledger.csv`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(rLedger.status).toBe(200);
    expect(rLedger.headers.get("content-type")).toMatch(/text\/csv/i);
    expect(rLedger.headers.get("content-disposition")).toContain('ledger-journal.csv');
    const ledgerBody = await rLedger.text();
    expect(ledgerBody).toContain("'=SUM(1,2)");
    expect(ledgerBody).toContain("5000000");
  });

  it("supports GET/PATCH /api/profile with validation and never leaks secrets", async () => {
    expect((await fetch(`${baseUrl}/api/profile`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/profile`, { method: "PATCH" })).status).toBe(401);

    const launch = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const ws = await launch.json();

    const rGet = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    expect(rGet.status).toBe(200);
    const getJson = await rGet.json();
    expect(getJson.user.id).toBe(ws.user.id);
    expect(getJson.user).not.toHaveProperty("passwordHash");
    expect(getJson.user).not.toHaveProperty("walletOwnerKeyEnc");

    // Validation failures
    for (const bad of [{}, { fullName: "A" }, { upiVpa: "not-a-valid-vpa" }]) {
      const rBad = await fetch(`${baseUrl}/api/profile`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${ws.accessToken}`,
        },
        body: JSON.stringify(bad),
      });
      expect(rBad.status, JSON.stringify(bad)).toBe(400);
    }

    // Valid update
    const rOk = await fetch(`${baseUrl}/api/profile`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ws.accessToken}`,
      },
      body: JSON.stringify({ fullName: "Aarav Updated", upiVpa: "aarav.new@okaxis" }),
    });
    expect(rOk.status).toBe(200);
    const okJson = await rOk.json();
    expect(okJson.user.fullName).toBe("Aarav Updated");
    expect(okJson.user.upiVpa).toBe("aarav.new@okaxis");
    expect(okJson.user).not.toHaveProperty("walletOwnerKeyEnc");

    // Allow clearing upiVpa to null
    const rNull = await fetch(`${baseUrl}/api/profile`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ws.accessToken}`,
      },
      body: JSON.stringify({ upiVpa: null }),
    });
    expect(rNull.status).toBe(200);
    expect((await rNull.json()).user.upiVpa).toBeNull();
  });

  it("includes fxMeta in /api/public/metrics and /api/dashboard/overview", async () => {
    const rPub = await fetch(`${baseUrl}/api/public/metrics`);
    expect(rPub.status).toBe(200);
    const pubJson = await rPub.json();
    expect(pubJson.fxMeta).toMatchObject({ source: "fallback", inrPerUsdc: 84.5, inrPerEth: 250000 });

    const launch = await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" });
    const ws = await launch.json();
    const rDash = await fetch(`${baseUrl}/api/dashboard/overview`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    expect(rDash.status).toBe(200);
    const dashJson = await rDash.json();
    expect(dashJson.fxMeta).toMatchObject({ source: "fallback", inrPerEth: 250000 });
  });

  it("surgically removes only caller workspace dispute OpsExceptions on sandbox reset", async () => {
    const wsA = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();
    const wsB = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();

    const invA = await mockDb.invoice.findFirst({ where: { payeeUserId: wsA.user.id } });
    const invB = await mockDb.invoice.findFirst({ where: { payeeUserId: wsB.user.id } });
    await mockDb.invoice.update({ where: { id: invA.id }, data: { status: "FUNDED" } });
    await mockDb.invoice.update({ where: { id: invB.id }, data: { status: "FUNDED" } });

    expect(
      (
        await fetch(`${baseUrl}/api/invoices/${invA.id}/dispute`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${wsA.accessToken}` },
          body: JSON.stringify({ reason: "Workspace A dispute" }),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/invoices/${invB.id}/dispute`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${wsB.accessToken}` },
          body: JSON.stringify({ reason: "Workspace B dispute" }),
        })
      ).status
    ).toBe(200);

    expect(await mockDb.opsException.count({ where: { category: "INVOICE_DISPUTED" } })).toBe(2);

    // Reset wsA ONLY
    const rReset = await fetch(`${baseUrl}/api/auth/sandbox/reset`, {
      method: "POST",
      headers: { Authorization: `Bearer ${wsA.accessToken}` },
    });
    expect(rReset.status).toBe(200);

    const remaining = await mockDb.opsException.findMany({ where: { category: "INVOICE_DISPUTED" } });
    expect(remaining).toHaveLength(1);
    expect(remaining[0].details.workspaceId).toBe(wsB.workspaceId);
  });

  it("handles POST /api/public/invoices/:slug/simulate-pay guards and returns 403 on cross-workspace switch", async () => {
    const wsA = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();
    const wsB = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();

    // Cross-workspace persona switch MUST be HTTP 403
    const rSwitch = await fetch(`${baseUrl}/api/auth/sandbox/switch`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${wsA.accessToken}` },
      body: JSON.stringify({ targetUserId: wsB.user.id }),
    });
    expect(rSwitch.status).toBe(403);

    const invA = await mockDb.invoice.findFirst({ where: { payeeUserId: wsA.user.id } });
    // Create a UPI intent for invA (no auth needed for public pay-upi)
    const rPay = await fetch(`${baseUrl}/api/public/invoices/${invA.slug}/pay-upi`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": "idem_pub_sim_pay_01" },
      body: JSON.stringify({}),
    });
    expect(rPay.status).toBe(201);
    const { intent } = await rPay.json();

    // Wrong intentId -> 404
    const rWrongIntent = await fetch(`${baseUrl}/api/public/invoices/${invA.slug}/simulate-pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentId: "int_does_not_exist" }),
    });
    expect(rWrongIntent.status).toBe(404);

    // Non-sandbox provider -> 400
    await mockDb.paymentIntent.create({
      data: {
        id: "int_live_rzp",
        idempotencyKey: "idem_live_rzp",
        userId: wsA.user.id,
        kind: "INVOICE_FUND",
        invoiceId: invA.id,
        providerName: "razorpayx",
        providerRef: "rzp_live_1",
      },
    });
    const rNonSbx = await fetch(`${baseUrl}/api/public/invoices/${invA.slug}/simulate-pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentId: "int_live_rzp" }),
    });
    expect(rNonSbx.status).toBe(400);

    // Valid unauthenticated call -> 200 scheduled
    const rOk = await fetch(`${baseUrl}/api/public/invoices/${invA.slug}/simulate-pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentId: intent.id, chaosMode: "NORMAL" }),
    });
    expect(rOk.status).toBe(200);
    const okJson = await rOk.json();
    expect(okJson.scheduled).toBe(true);

    // Non-OPEN invoice -> 409
    await mockDb.invoice.update({ where: { id: invA.id }, data: { status: "FUNDED" } });
    const r409 = await fetch(`${baseUrl}/api/public/invoices/${invA.slug}/simulate-pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentId: intent.id }),
    });
    expect(r409.status).toBe(409);

    // Sandbox disabled -> 403
    process.env.SANDBOX_DEMO_ENABLED = "false";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
    const rOff = await fetch(`${baseUrl}/api/public/invoices/${invA.slug}/simulate-pay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ intentId: intent.id }),
    });
    expect(rOff.status).toBe(403);
  });

  it("gates recordWalletInvoiceFund on INVOICE_ESCROW_ADDRESS && SEPOLIA_RPC_URL without requiring unrelated contracts", async () => {
    const ws = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();
    const inv = await mockDb.invoice.findFirst({ where: { payeeUserId: ws.user.id } });
    const escrowAddress = "0x1111111111111111111111111111111111111111";
    const payerAddr = "0x2222222222222222222222222222222222222222";
    const txHash = "0x" + "ab".repeat(32);

    // ONLY set INVOICE_ESCROW_ADDRESS + SEPOLIA_RPC_URL (CREDENTIAL_REGISTRY_ADDRESS deliberately empty!)
    process.env.INVOICE_ESCROW_ADDRESS = escrowAddress;
    process.env.SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
    delete process.env.CREDENTIAL_REGISTRY_ADDRESS;
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();

    // 1. Missing receipt -> 400
    mockProviderState.getTransactionReceipt.mockResolvedValueOnce(null);
    const rMissing = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    expect(rMissing.status).toBe(400);
    expect(mockProviderState.getTransactionReceipt).toHaveBeenCalledWith(txHash);

    // 2. Reverted tx -> 400
    mockProviderState.getTransactionReceipt.mockResolvedValueOnce({ status: 0, logs: [] });
    const rRev = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    expect(rRev.status).toBe(400);

    // 3. Receipt missing matching InvoiceFunded log -> 400
    mockProviderState.getTransactionReceipt.mockResolvedValueOnce({ status: 1, logs: [] });
    const rNoLog = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    expect(rNoLog.status).toBe(400);

    // 4. Valid InvoiceFunded log -> 200 verifiedOnChain: true
    const iface = new ethers.Interface(INVOICE_ESCROW_ABI);
    const encoded = iface.encodeEventLog("InvoiceFunded", [
      inv.chainInvoiceId,
      payerAddr,
      ws.user.smartWalletAddress,
      inv.amountUsdc,
      inv.feeUsdc,
      Math.floor(inv.autoReleaseAt.getTime() / 1000),
      false,
    ]);
    mockProviderState.getTransactionReceipt.mockResolvedValueOnce({
      status: 1,
      logs: [{ address: escrowAddress, topics: encoded.topics, data: encoded.data }],
    });
    const rOk = await fetch(`${baseUrl}/api/public/invoices/${inv.slug}/record-wallet-fund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txHash }),
    });
    expect(rOk.status).toBe(200);
    const okJson = await rOk.json();
    expect(okJson.ok).toBe(true);
    expect(okJson.verifiedOnChain).toBe(true);
    expect(okJson.invoice.status).toBe("FUNDED");
    expect(okJson.invoice.fundingRail).toBe("DIRECT_WALLET");
    expect(okJson.invoice.payerAddress.toLowerCase()).toBe(payerAddr.toLowerCase());
  });
});
