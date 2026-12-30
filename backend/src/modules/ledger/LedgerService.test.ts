import { describe, it, expect } from "vitest";
import {
  validateBalancedLines,
  signedDelta,
  UnbalancedJournalError,
} from "./LedgerService";
import {
  parseDecimalToAtomic,
  formatAtomic,
  inrPaisaToUsdcAtomic,
  usdcAtomicToInrPaisa,
  computeFeeBps,
} from "../../utils/money";
import {
  encryptSecret,
  decryptSecret,
  signWebhookPayload,
  verifyWebhookSignature,
  hashOtp,
  safeEqualHex,
} from "../../utils/crypto";

describe("Double-Entry Ledger Invariants", () => {
  it("accepts balanced multi-line entries per currency", () => {
    expect(() =>
      validateBalancedLines([
        { direction: "DEBIT", amount: 100_000000n, currency: "USDC" },
        { direction: "CREDIT", amount: 99_000000n, currency: "USDC" },
        { direction: "CREDIT", amount: 1_000000n, currency: "USDC" },
      ])
    ).not.toThrow();
  });

  it("rejects unbalanced journals", () => {
    expect(() =>
      validateBalancedLines([
        { direction: "DEBIT", amount: 100_000000n, currency: "USDC" },
        { direction: "CREDIT", amount: 99_000000n, currency: "USDC" },
      ])
    ).toThrow(UnbalancedJournalError);
  });

  it("rejects zero or negative line amounts", () => {
    expect(() =>
      validateBalancedLines([
        { direction: "DEBIT", amount: 0n, currency: "USDC" },
        { direction: "CREDIT", amount: 0n, currency: "USDC" },
      ])
    ).toThrow();
  });

  it("computes debit-normal and credit-normal balance deltas accurately", () => {
    expect(signedDelta("ASSET", "DEBIT", 50n)).toBe(50n);
    expect(signedDelta("ASSET", "CREDIT", 50n)).toBe(-50n);
    expect(signedDelta("LIABILITY", "CREDIT", 50n)).toBe(50n);
    expect(signedDelta("LIABILITY", "DEBIT", 50n)).toBe(-50n);
    expect(signedDelta("REVENUE", "CREDIT", 10n)).toBe(10n);
  });
});

describe("Atomic Integer Money Arithmetic", () => {
  it("parses and formats USDC (6 decimals) with zero float drift", () => {
    expect(parseDecimalToAtomic("123.456789", 6)).toBe(123_456789n);
    expect(formatAtomic(123_456789n, 6, 2)).toBe("123.45");
    expect(formatAtomic(5_000000n, 6)).toBe("5");
  });

  it("converts INR paisa to USDC atomic and back deterministically", () => {
    const usdc = inrPaisaToUsdcAtomic(8450_00n, 84.5);
    expect(usdc).toBe(100_000000n);
    expect(usdcAtomicToInrPaisa(usdc, 84.5)).toBe(8450_00n);
  });

  it("computes basis-point fees cleanly", () => {
    expect(computeFeeBps(100_000000n, 100)).toBe(1_000000n); // 1%
  });
});

describe("Cryptography & HMAC Webhook Verification", () => {
  it("round-trips AES-256-GCM encrypted session keys and detects tampering", () => {
    const secret = "test-master-encryption-secret-32-bytes!!";
    const env = encryptSecret("0xabc123privatekey", secret);
    expect(env).not.toContain("0xabc123");
    expect(decryptSecret(env, secret)).toBe("0xabc123privatekey");
    const parts = env.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
    expect(() => decryptSecret(tampered, secret)).toThrow();
  });

  it("verifies HMAC-SHA256 webhook signatures and rejects stale/tampered payloads", () => {
    const secret = "whsec_test_1234567890";
    const body = Buffer.from(JSON.stringify({ eventId: "evt_1", amount: "500000" }));
    const ts = Math.floor(Date.now() / 1000).toString();
    const sig = signWebhookPayload(body, ts, secret);

    expect(verifyWebhookSignature(body, ts, sig, secret).valid).toBe(true);
    expect(verifyWebhookSignature(Buffer.from('{"tampered":true}'), ts, sig, secret).valid).toBe(false);
    expect(verifyWebhookSignature(body, (Number(ts) - 999).toString(), sig, secret).valid).toBe(false);
  });

  it("hashes OTPs with pepper and checks equality in constant time", () => {
    const h1 = hashOtp("482913", "pepper-a");
    const h2 = hashOtp("482913", "pepper-b");
    expect(h1).not.toBe("482913");
    expect(safeEqualHex(h1, h2)).toBe(false);
    expect(safeEqualHex(h1, hashOtp("482913", "pepper-a"))).toBe(true);
  });
});
