import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { InMemoryPrisma } from "./helpers/inMemoryPrisma";

const BANNED_HARDHAT_KEYS = [
  "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

const KEY_ENV_VARS = [
  "VERIFYING_SIGNER_PRIVATE_KEY",
  "SETTLEMENT_OPERATOR_PRIVATE_KEY",
  "CREDENTIAL_ISSUER_PRIVATE_KEY",
  "RELAYER_PRIVATE_KEY",
] as const;

vi.mock("../src/db/prisma", async () => {
  const { InMemoryPrisma: Impl } = await import("./helpers/inMemoryPrisma");
  return { prisma: new Impl() };
});

vi.mock("../src/modules/aa/BundlerClient", () => ({
  computeSmartWalletAddress: vi.fn(async (owner: string) => owner),
  signCredentialMintPermit: vi.fn(async () => "0xsig_mock"),
}));

async function getMockDb(): Promise<InMemoryPrisma> {
  const mod = await import("../src/db/prisma");
  return mod.prisma as unknown as InMemoryPrisma;
}

describe("getEnv() security validation", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    for (const k of KEY_ENV_VARS) delete process.env[k];
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = "test-jwt-secret-1234567890abcdef";
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "test-webhook-hmac-secret-123456";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("rejects every banned Hardhat default private key across all key env vars", async () => {
    const { getEnv, resetEnvCache } = await import("../src/config/env");

    for (const envVar of KEY_ENV_VARS) {
      for (const banned of BANNED_HARDHAT_KEYS) {
        resetEnvCache();
        process.env[envVar] = banned;
        expect(() => getEnv(), `${envVar}=${banned.slice(0, 8)}`).toThrow(/SECURITY ERROR/);

        resetEnvCache();
        process.env[envVar] = `0x${banned.toUpperCase()}`;
        expect(() => getEnv(), `${envVar}=0x${banned.slice(0, 8).toUpperCase()}`).toThrow(
          /SECURITY ERROR/
        );
        delete process.env[envVar];
      }
    }
  });

  it("accepts non-banned private keys cleanly", async () => {
    process.env.RELAYER_PRIVATE_KEY = "0x" + "11".repeat(32);
    const { getEnv, resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
    expect(getEnv().RELAYER_PRIVATE_KEY).toBe("0x" + "11".repeat(32));
  });

  it("fails closed in production when required secrets are missing", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.OTP_PEPPER;
    delete process.env.SESSION_KEY_ENCRYPTION_KEY;
    delete process.env.WEBHOOK_HMAC_SECRET;

    const { getEnv, resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
    expect(() => getEnv()).toThrow();
  });
});

describe("AuthService security regressions (zero hardcoded bypasses)", () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    const mockDb = await getMockDb();
    mockDb.reset();
    process.env = { ...originalEnv };
    process.env.NODE_ENV = "test";
    process.env.JWT_ACCESS_SECRET = "test-jwt-secret-1234567890abcdef";
    process.env.OTP_PEPPER = "test-otp-pepper-1234567890abcdef";
    process.env.SESSION_KEY_ENCRYPTION_KEY = "test-session-key-enc-secret-32-bytes-long!";
    process.env.WEBHOOK_HMAC_SECRET = "test-webhook-hmac-secret-123456";
    const { resetEnvCache } = await import("../src/config/env");
    resetEnvCache();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("rejects hardcoded legacy OTP 199991 for both SIGNUP and LOGIN", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    await AuthService.requestOtp("alice@example.com", "SIGNUP");
    await expect(
      AuthService.verifyOtp("alice@example.com", "199991", "SIGNUP")
    ).rejects.toThrow(/Invalid verification code/);

    await AuthService.requestOtp("alice@example.com", "LOGIN");
    await expect(
      AuthService.verifyOtp("alice@example.com", "199991", "LOGIN")
    ).rejects.toThrow(/Invalid verification code/);
  });

  it("rejects legacy admin@12345 bypass for nonexistent and real users", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");

    await expect(
      AuthService.loginStep1("admin@invisibleweb3.app", "admin@12345")
    ).rejects.toThrow(/Invalid email or password/);

    await AuthService.signup({
      email: "real@example.com",
      fullName: "Real User",
      password: "Strong!Password1",
    });

    await expect(
      AuthService.loginStep1("real@example.com", "admin@12345")
    ).rejects.toThrow(/Invalid email or password/);

    await expect(
      AuthService.loginStep2("real@example.com", "admin@12345", "199991")
    ).rejects.toThrow(/Invalid credentials/);
  });

  it("enforces OTP expiry, single-use consumption, and maxAttempts lockout", async () => {
    const mockDb = await getMockDb();
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const { hashOtp } = await import("../src/utils/crypto");

    // Seed an active OTP with known code (hashed with pepper)
    await mockDb.otpChallenge.create({
      data: {
        target: "bob@example.com",
        codeHash: hashOtp("654321", process.env.OTP_PEPPER!),
        purpose: "LOGIN",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(await AuthService.verifyOtp("bob@example.com", "654321", "LOGIN")).toBe(true);
    // Replay rejected
    await expect(AuthService.verifyOtp("bob@example.com", "654321", "LOGIN")).rejects.toThrow(
      /No active verification code/
    );

    // Expired OTP rejected
    await mockDb.otpChallenge.create({
      data: {
        target: "exp@example.com",
        codeHash: hashOtp("111222", process.env.OTP_PEPPER!),
        purpose: "LOGIN",
        expiresAt: new Date(Date.now() - 1_000),
      },
    });
    await expect(AuthService.verifyOtp("exp@example.com", "111222", "LOGIN")).rejects.toThrow(
      /expired/
    );

    // Lockout after 5 wrong guesses even if 6th try is right
    await mockDb.otpChallenge.create({
      data: {
        target: "lock@example.com",
        codeHash: hashOtp("222333", process.env.OTP_PEPPER!),
        purpose: "LOGIN",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    for (let i = 0; i < 5; i++) {
      await expect(AuthService.verifyOtp("lock@example.com", "999999", "LOGIN")).rejects.toThrow(
        /Invalid verification code/
      );
    }
    await expect(AuthService.verifyOtp("lock@example.com", "222333", "LOGIN")).rejects.toThrow(
      /Too many invalid attempts/
    );
  });

  it("rotates refresh tokens and blocks replay of revoked tokens", async () => {
    const { AuthService, sanitizeUser } = await import("../src/modules/auth/AuthService");
    const sbx = await AuthService.launchFounderSandbox();

    const sanitized = sanitizeUser({
      ...sbx.user,
      passwordHash: "secret-argon2-hash",
      walletOwnerKeyEnc: "iv.tag.ciphertext",
    });
    expect(sanitized).not.toHaveProperty("passwordHash");
    expect(sanitized).not.toHaveProperty("walletOwnerKeyEnc");

    const rotated = await AuthService.rotateRefreshToken(sbx.tokens.refreshToken);
    expect(rotated.tokens.refreshToken).not.toBe(sbx.tokens.refreshToken);
    await expect(AuthService.rotateRefreshToken(sbx.tokens.refreshToken)).rejects.toThrow(
      /Invalid or expired refresh session/
    );
  });

  it("blocks cross-workspace sandbox persona switching", async () => {
    const { AuthService } = await import("../src/modules/auth/AuthService");
    const wsA = await AuthService.launchFounderSandbox();
    const wsB = await AuthService.launchFounderSandbox();

    // Same workspace switch succeeds
    const elenaA = wsA.personas.find((p) => p.key === "client")!;
    const switched = await AuthService.switchSandboxPersona(wsA.workspaceId, elenaA.userId);
    expect(switched.user.id).toBe(elenaA.userId);

    // Cross-workspace switch rejected
    await expect(
      AuthService.switchSandboxPersona(wsA.workspaceId, wsB.user.id)
    ).rejects.toThrow(/Unauthorized sandbox persona switch/);
  });
});
