import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  LedgerService,
  SYSTEM_ACCOUNTS,
  InsufficientFundsError,
  UnbalancedJournalError,
  agentAccountCode,
  signedDelta,
  userAccountCode,
  validateBalancedLines,
} from "../src/modules/ledger/LedgerService";
import {
  computeFeeBps,
  formatAtomic,
  inrPaisaToUsdcAtomic,
  parseDecimalToAtomic,
  usdcAtomicToInrPaisa,
} from "../src/utils/money";
import { InMemoryPrisma } from "./helpers/inMemoryPrisma";

describe("Ledger invariants (multi-currency, locks, negative prevention, idempotency)", () => {
  let db: InMemoryPrisma;

  beforeEach(() => {
    db = new InMemoryPrisma();
  });

  it("accepts balanced multi-currency journals when each currency balances independently", () => {
    expect(() =>
      validateBalancedLines([
        { direction: "DEBIT", amount: 8450_00n, currency: "INR" },
        { direction: "CREDIT", amount: 8450_00n, currency: "INR" },
        { direction: "DEBIT", amount: 100_000000n, currency: "USDC" },
        { direction: "CREDIT", amount: 99_000000n, currency: "USDC" },
        { direction: "CREDIT", amount: 1_000000n, currency: "USDC" },
      ])
    ).not.toThrow();
  });

  it("rejects multi-currency journal when one currency balances and the other is off by 1 unit", () => {
    expect(() =>
      validateBalancedLines([
        { direction: "DEBIT", amount: 100_000000n, currency: "USDC" },
        { direction: "CREDIT", amount: 100_000000n, currency: "USDC" },
        { direction: "DEBIT", amount: 8450_00n, currency: "INR" },
        { direction: "CREDIT", amount: 8449_99n, currency: "INR" },
      ])
    ).toThrow(UnbalancedJournalError);
  });

  it("rejects single-line journals and negative line amounts", () => {
    expect(() =>
      validateBalancedLines([{ direction: "DEBIT", amount: 100n, currency: "USDC" }])
    ).toThrow(/at least 2 lines/);
    expect(() =>
      validateBalancedLines([
        { direction: "DEBIT", amount: -10n, currency: "USDC" },
        { direction: "CREDIT", amount: -10n, currency: "USDC" },
      ])
    ).toThrow(/strictly positive/);
  });

  it("acquires SELECT ... FOR UPDATE row locks in strictly ascending account code order", async () => {
    await db.$transaction(async (tx) => {
      // Intentionally feed unsorted codes (z -> s -> a)
      await LedgerService.postJournal(tx as any, {
        idempotencyKey: "lock_order_test_1",
        entryType: "TEST_LOCK_ORDER",
        description: "Verify ascending row lock ordering",
        lines: [
          {
            accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: 100_000000n,
          },
          {
            accountCode: userAccountCode("z_user", "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: "z_user",
            direction: "CREDIT",
            amount: 60_000000n,
          },
          {
            accountCode: agentAccountCode("a_agent"),
            accountType: "LIABILITY",
            currency: "USDC",
            direction: "CREDIT",
            amount: 40_000000n,
          },
        ],
      });
    });

    expect(db.rawQueries.length).toBe(1);
    const lockQuery = db.rawQueries[0];
    expect(lockQuery.sql).toMatch(/ORDER BY code ASC/i);
    expect(lockQuery.sql).toMatch(/FOR UPDATE/i);
    expect(lockQuery.values).toEqual([
      "agent:a_agent:usdc:available",
      "system:fx_counter:usdc",
      "user:z_user:usdc:available",
    ]);
  });

  it("prevents negative user liability balances and rolls back all journal writes", async () => {
    await expect(
      db.$transaction(async (tx) => {
        await LedgerService.postJournal(tx as any, {
          idempotencyKey: "overdraft_attempt",
          entryType: "OFFRAMP_HOLD",
          description: "Attempt to withdraw without balance",
          lines: [
            {
              accountCode: userAccountCode("u1", "available"),
              accountType: "LIABILITY",
              currency: "USDC",
              ownerUserId: "u1",
              allowNegative: false,
              direction: "DEBIT",
              amount: 10_000000n,
            },
            {
              accountCode: userAccountCode("u1", "withdrawal_hold"),
              accountType: "LIABILITY",
              currency: "USDC",
              ownerUserId: "u1",
              direction: "CREDIT",
              amount: 10_000000n,
            },
          ],
        });
      })
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    expect(await db.journalEntry.count()).toBe(0);
    expect(await db.journalLine.count()).toBe(0);
    const bal = await LedgerService.getUserBalances(db as any, "u1");
    expect(bal.availableUsdc).toBe(0n);
    expect(bal.withdrawalHoldUsdc).toBe(0n);
  });

  it("prevents concurrent double-spend across two simultaneous 60 USDC debits on a 100 USDC balance", async () => {
    await db.$transaction(async (tx) => {
      await LedgerService.postJournal(tx as any, {
        idempotencyKey: "seed_double_spend",
        entryType: "OPENING",
        description: "Fund 100 USDC",
        lines: [
          {
            accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
            accountType: "CLEARING",
            currency: "USDC",
            allowNegative: true,
            direction: "DEBIT",
            amount: 100_000000n,
          },
          {
            accountCode: userAccountCode("alice", "available"),
            accountType: "LIABILITY",
            currency: "USDC",
            ownerUserId: "alice",
            direction: "CREDIT",
            amount: 100_000000n,
          },
        ],
      });
    });

    const debit = (key: string) =>
      db.$transaction(async (tx) =>
        LedgerService.postJournal(tx as any, {
          idempotencyKey: key,
          entryType: "OFFRAMP_HOLD",
          description: "Withdraw 60 USDC",
          lines: [
            {
              accountCode: userAccountCode("alice", "available"),
              accountType: "LIABILITY",
              currency: "USDC",
              ownerUserId: "alice",
              allowNegative: false,
              direction: "DEBIT",
              amount: 60_000000n,
            },
            {
              accountCode: userAccountCode("alice", "withdrawal_hold"),
              accountType: "LIABILITY",
              currency: "USDC",
              ownerUserId: "alice",
              direction: "CREDIT",
              amount: 60_000000n,
            },
          ],
        })
      );

    const results = await Promise.allSettled([debit("wd_1"), debit("wd_2")]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientFundsError);

    const bal = await LedgerService.getUserBalances(db as any, "alice");
    expect(bal.availableUsdc).toBe(40_000000n);
    expect(bal.withdrawalHoldUsdc).toBe(60_000000n);
    expect(await LedgerService.getTotalUserLiabilityUsdc(db as any)).toBe(100_000000n);
  });

  it("deduplicates repeated postJournal calls with the same idempotencyKey without double-crediting", async () => {
    const input = {
      idempotencyKey: "dup_credit_key",
      entryType: "DEPOSIT",
      description: "Credit 25 USDC",
      lines: [
        {
          accountCode: SYSTEM_ACCOUNTS.FX_COUNTER_USDC,
          accountType: "CLEARING" as const,
          currency: "USDC" as const,
          allowNegative: true,
          direction: "DEBIT" as const,
          amount: 25_000000n,
        },
        {
          accountCode: userAccountCode("bob", "available"),
          accountType: "LIABILITY" as const,
          currency: "USDC" as const,
          ownerUserId: "bob",
          direction: "CREDIT" as const,
          amount: 25_000000n,
        },
      ],
    };

    const first = await db.$transaction((tx) => LedgerService.postJournal(tx as any, input));
    const second = await db.$transaction((tx) => LedgerService.postJournal(tx as any, input));

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.entry.id).toBe(first.entry.id);
    expect((await LedgerService.getUserBalances(db as any, "bob")).availableUsdc).toBe(25_000000n);
    expect(await db.journalEntry.count()).toBe(1);
  });

  it("computes debit/credit normal signed deltas across all AccountTypes", () => {
    expect(signedDelta("ASSET", "DEBIT", 100n)).toBe(100n);
    expect(signedDelta("ASSET", "CREDIT", 100n)).toBe(-100n);
    expect(signedDelta("CLEARING", "DEBIT", 100n)).toBe(100n);
    expect(signedDelta("CLEARING", "CREDIT", 100n)).toBe(-100n);
    expect(signedDelta("LIABILITY", "CREDIT", 100n)).toBe(100n);
    expect(signedDelta("LIABILITY", "DEBIT", 100n)).toBe(-100n);
    expect(signedDelta("REVENUE", "CREDIT", 100n)).toBe(100n);
    expect(signedDelta("REVENUE", "DEBIT", 100n)).toBe(-100n);
  });
});

describe("Money integer arithmetic edge cases", () => {
  it("rejects negative, malformed, and over-precision decimal inputs", () => {
    expect(() => parseDecimalToAtomic("-1.00", 6)).toThrow();
    expect(() => parseDecimalToAtomic("10.1234567", 6)).toThrow(/exceeds 6 decimal precision/);
    expect(() => parseDecimalToAtomic("abc", 2)).toThrow();
  });

  it("formats negative and fixed-place values cleanly", () => {
    expect(formatAtomic(-5_120000n, 6, 2)).toBe("-5.12");
    expect(formatAtomic(100_00n, 2, 2)).toBe("100.00");
    expect(formatAtomic(100_50n, 2)).toBe("100.5");
  });

  it("rejects zero or negative FX rates in conversions", () => {
    expect(() => inrPaisaToUsdcAtomic(100_00n, 0)).toThrow(/positive/);
    expect(() => usdcAtomicToInrPaisa(1_000000n, -84.5)).toThrow(/positive/);
  });

  it("computes integer basis-point fees flooring sub-unit remainders", () => {
    expect(computeFeeBps(100_000000n, 100)).toBe(1_000000n);
    expect(computeFeeBps(1n, 100)).toBe(0n);
    expect(computeFeeBps(250_000000n, 50)).toBe(1_250000n);
  });
});

describe("Prisma schema integrity invariants (offline)", () => {
  it("enforces required unique constraints for idempotency and webhook replay protection", () => {
    const schemaPath = path.resolve(__dirname, "../prisma/schema.prisma");
    const schema = fs.readFileSync(schemaPath, "utf8");

    expect(schema).toContain("@@unique([provider, externalEventId])");
    expect(schema).toMatch(/model JournalEntry[\s\S]*?idempotencyKey\s+String\s+@unique/);
    expect(schema).toMatch(/model PaymentIntent[\s\S]*?idempotencyKey\s+String\s+@unique/);
    expect(schema).toMatch(/model OutboxEvent[\s\S]*?dedupeKey\s+String\s+@unique/);
    expect(schema).toMatch(/model IndexerCursor[\s\S]*?@@unique\(\[chainId, contractName\]\)/);
    expect(schema).toContain("enum InvoiceStatus");
    expect(schema).toContain("DISPUTED");
    expect(schema).toContain("REFUNDED");
    expect(schema).toContain("COMPENSATING");
    expect(schema).toContain("DEAD_LETTER");
  });
});
