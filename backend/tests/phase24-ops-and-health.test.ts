import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import http from "http";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import jwt from "jsonwebtoken";
import type { InMemoryPrisma } from "./helpers/inMemoryPrisma";

const TEST_JWT_SECRET = "test-jwt-secret-1234567890abcdef-p24";
const TEST_OTP_PEPPER = "test-otp-pepper-1234567890abcdef-p24";
const TEST_ENC_KEY = "test-session-key-enc-secret-32-bytes-long!-p24";
const TEST_WEBHOOK_SECRET = "test-webhook-hmac-secret-123456-p24";
const TEST_RELAYER_KEY = "0x" + "77".repeat(32);

vi.mock("../src/db/prisma", async () => {
  const { InMemoryPrisma: Impl } = await import("./helpers/inMemoryPrisma");
  return { prisma: new Impl() };
});

vi.mock("../src/modules/aa/BundlerClient", async () => {
  const actual = await vi.importActual<any>("../src/modules/aa/BundlerClient");
  return {
    ...actual,
    computeSmartWalletAddress: vi.fn(async (owner: string) => owner),
    signCredentialMintPermit: vi.fn(async () => "0xsig_mock_permit"),
    readOnChainSolvencyMetrics: vi.fn(async () => ({
      vaultBalanceUsdc: 1_000_000_000000n,
      escrowBalanceUsdc: 25_000000n,
      paymasterEthWei: 350_000_000_000_000_000n,
      remainingOutflowUsdc: 50_000_000000n,
      totalSponsoredOps: 9n,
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

function assertNoSecretsLeaked(bodyText: string): void {
  for (const secret of [
    TEST_JWT_SECRET,
    TEST_OTP_PEPPER,
    TEST_ENC_KEY,
    TEST_WEBHOOK_SECRET,
    TEST_RELAYER_KEY,
    "77".repeat(32),
  ]) {
    expect(bodyText).not.toContain(secret);
  }
}

describe("Phase 24 health readiness, ops preflight, live reconcile & gen:env", () => {
  beforeAll(async () => {
    vi.resetModules();
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET;
    process.env.OTP_PEPPER = TEST_OTP_PEPPER;
    process.env.SESSION_KEY_ENCRYPTION_KEY = TEST_ENC_KEY;
    process.env.WEBHOOK_HMAC_SECRET = TEST_WEBHOOK_SECRET;
    process.env.RELAYER_PRIVATE_KEY = TEST_RELAYER_KEY;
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
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  beforeEach(() => {
    mockDb.reset();
  });

  it("returns upgraded /readyz payload (200 ok / 503 on DB failure) with zero leaked secrets", async () => {
    const rOk = await fetch(`${baseUrl}/readyz`);
    expect(rOk.status).toBe(200);
    const okText = await rOk.text();
    assertNoSecretsLeaked(okText);

    const okJson = JSON.parse(okText);
    expect(okJson).toMatchObject({
      ok: true,
      db: "connected",
      rpc: "skipped",
      contractsConfigured: false,
      railMode: "sandbox",
      usdcMode: "test",
      fxSource: "fallback",
      cookieSameSite: "lax",
    });
    expect(typeof okJson.uptimeSec).toBe("number");
    expect(typeof okJson.timestamp).toBe("string");

    mockDb.failNextRaw = true;
    const rFail = await fetch(`${baseUrl}/readyz`);
    expect(rFail.status).toBe(503);
    const failText = await rFail.text();
    assertNoSecretsLeaked(failText);
    const failJson = JSON.parse(failText);
    expect(failJson.ok).toBe(false);
    expect(failJson.db).toBe("error");
  });

  it("serves GET /api/ops/preflight with RBAC and zero leaked secrets", async () => {
    expect((await fetch(`${baseUrl}/api/ops/preflight`)).status).toBe(401);

    const plainToken = makeToken({ sub: "u_plain", role: "USER", isSandbox: false });
    expect(
      (
        await fetch(`${baseUrl}/api/ops/preflight`, {
          headers: { Authorization: `Bearer ${plainToken}` },
        })
      ).status
    ).toBe(403);

    const ws = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();
    const rSbx = await fetch(`${baseUrl}/api/ops/preflight`, {
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    expect(rSbx.status).toBe(200);
    const sbxText = await rSbx.text();
    assertNoSecretsLeaked(sbxText);
    const sbxJson = JSON.parse(sbxText);
    expect(typeof sbxJson.readyForProd).toBe("boolean");
    expect(sbxJson.readyForProd).toBe(false); // sandbox defaults include warn items
    expect(sbxJson.checks.map((c: any) => c.id)).toEqual([
      "database",
      "envSecretsConfigured",
      "noBannedHardhatKeys",
      "cookieSameSite",
      "sepoliaContracts",
      "fiatRailMode",
      "emailMode",
      "bundlerMode",
      "paymasterEth",
    ]);

    const adminToken = makeToken({ sub: "ops_admin_1", role: "OPS_ADMIN" });
    const rAdmin = await fetch(`${baseUrl}/api/ops/preflight`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(rAdmin.status).toBe(200);
    assertNoSecretsLeaked(await rAdmin.text());
  });

  it("runs POST /api/ops/reconcile for sandbox and OPS_ADMIN, persisting SolvencySnapshot", async () => {
    expect((await fetch(`${baseUrl}/api/ops/reconcile`, { method: "POST" })).status).toBe(401);

    const plainToken = makeToken({ sub: "u_plain", role: "USER", isSandbox: false });
    expect(
      (
        await fetch(`${baseUrl}/api/ops/reconcile`, {
          method: "POST",
          headers: { Authorization: `Bearer ${plainToken}` },
        })
      ).status
    ).toBe(403);

    const ws = await (await fetch(`${baseUrl}/api/auth/sandbox`, { method: "POST" })).json();
    const rSbx = await fetch(`${baseUrl}/api/ops/reconcile`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ws.accessToken}` },
    });
    expect(rSbx.status).toBe(200);
    const sbxJson = await rSbx.json();
    expect(sbxJson.ok).toBe(true);
    expect(sbxJson.snapshot.isSolvent).toBe(true);
    expect(sbxJson.snapshot.vaultBalanceUsdc).toBe("1000000000000");
    expect(sbxJson.snapshot.escrowBalanceUsdc).toBe("25000000");
    expect(await mockDb.solvencySnapshot.count()).toBe(1);

    // Sandbox still cannot mutate circuit breakers (403 regression guard)
    const rBreaker = await fetch(`${baseUrl}/api/ops/circuit-breakers`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${ws.accessToken}`,
      },
      body: JSON.stringify({ onrampPaused: true }),
    });
    expect(rBreaker.status).toBe(403);

    // OPS_ADMIN also permitted
    const adminToken = makeToken({ sub: "ops_admin_1", role: "OPS_ADMIN" });
    const rAdmin = await fetch(`${baseUrl}/api/ops/reconcile`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(rAdmin.status).toBe(200);
    expect((await rAdmin.json()).ok).toBe(true);
    expect(await mockDb.solvencySnapshot.count()).toBe(2);
  });

  it("verifies src/scripts/generate-env.ts prints only fresh random 32-byte hex keys without writing .env", () => {
    const backendRoot = path.resolve(__dirname, "..");
    const scriptPath = path.join(backendRoot, "src/scripts/generate-env.ts");
    const envPath = path.join(backendRoot, ".env");
    expect(fs.existsSync(scriptPath)).toBe(true);

    const envExistedBefore = fs.existsSync(envPath);
    const tsNodeBin = path.join(
      backendRoot,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "ts-node.cmd" : "ts-node"
    );

    const run = () =>
      execFileSync(tsNodeBin, ["--transpile-only", scriptPath], {
        cwd: backendRoot,
        encoding: "utf8",
        shell: process.platform === "win32",
      }).trim();

    const out1 = run();
    const out2 = run();
    expect(fs.existsSync(envPath)).toBe(envExistedBefore);

    const lines1 = out1.split(/\r?\n/);
    const lines2 = out2.split(/\r?\n/);
    expect(lines1).toHaveLength(4);
    expect(lines2).toHaveLength(4);

    const expectedKeys = [
      "JWT_ACCESS_SECRET",
      "OTP_PEPPER",
      "SESSION_KEY_ENCRYPTION_KEY",
      "WEBHOOK_HMAC_SECRET",
    ];
    for (let i = 0; i < 4; i++) {
      const m1 = lines1[i].match(/^([A-Z_]+)=([a-f0-9]{64})$/);
      const m2 = lines2[i].match(/^([A-Z_]+)=([a-f0-9]{64})$/);
      expect(m1, lines1[i]).not.toBeNull();
      expect(m2, lines2[i]).not.toBeNull();
      expect(m1![1]).toBe(expectedKeys[i]);
      expect(m2![1]).toBe(expectedKeys[i]);
      expect(m1![2]).not.toBe(m2![2]); // fresh randomness each run
    }
  });
});
