import { AccountType, Currency, EntryDirection, Prisma, PrismaClient } from "@prisma/client";

export type LedgerTx = Prisma.TransactionClient | PrismaClient;

export interface PostLineInput {
  accountCode: string;
  accountType: AccountType;
  ownerUserId?: string | null;
  allowNegative?: boolean;
  direction: EntryDirection;
  amount: bigint;
  currency: Currency;
}

export interface PostJournalInput {
  idempotencyKey: string;
  intentId?: string | null;
  entryType: string;
  description: string;
  txHash?: string | null;
  lines: PostLineInput[];
}

export class UnbalancedJournalError extends Error {
  constructor(currency: string, debits: bigint, credits: bigint) {
    super(`Unbalanced journal for ${currency}: debits=${debits} credits=${credits}`);
    this.name = "UnbalancedJournalError";
  }
}

export class InsufficientFundsError extends Error {
  constructor(accountCode: string, available: bigint, required: bigint) {
    super(`Insufficient funds in ${accountCode}: available=${available}, required=${required}`);
    this.name = "InsufficientFundsError";
  }
}

/**
 * Pure validation helper (exported for unit tests without DB).
 * Enforces:
 * - At least 2 lines
 * - Every line amount strictly positive (> 0n)
 * - Per-currency SUM(DEBIT) === SUM(CREDIT)
 */
export function validateBalancedLines(lines: Pick<PostLineInput, "direction" | "amount" | "currency">[]): void {
  if (lines.length < 2) {
    throw new Error("A double-entry journal must contain at least 2 lines");
  }
  const totals = new Map<Currency, { dr: bigint; cr: bigint }>();
  for (const line of lines) {
    if (line.amount <= 0n) {
      throw new Error(`Journal line amount must be strictly positive (got ${line.amount})`);
    }
    const bucket = totals.get(line.currency) || { dr: 0n, cr: 0n };
    if (line.direction === "DEBIT") bucket.dr += line.amount;
    else bucket.cr += line.amount;
    totals.set(line.currency, bucket);
  }
  for (const [currency, { dr, cr }] of totals.entries()) {
    if (dr !== cr) {
      throw new UnbalancedJournalError(currency, dr, cr);
    }
  }
}

/**
 * Signed balance delta convention:
 * - ASSET / CLEARING accounts increase on DEBIT, decrease on CREDIT
 * - LIABILITY / REVENUE accounts increase on CREDIT, decrease on DEBIT
 *
 * (Standard accounting equation: Assets + Clearing = Liabilities + Revenue)
 */
export function signedDelta(
  accountType: AccountType,
  direction: EntryDirection,
  amount: bigint
): bigint {
  const isDebitNormal = accountType === "ASSET" || accountType === "CLEARING";
  if (isDebitNormal) return direction === "DEBIT" ? amount : -amount;
  return direction === "CREDIT" ? amount : -amount;
}

export const SYSTEM_ACCOUNTS = {
  FIAT_CLEARING_INR: "system:fiat_clearing:inr",
  FIAT_CLEARING_OUT_INR: "system:fiat_clearing_out:inr",
  VAULT_USDC: "system:vault:usdc",
  ESCROW_POOL_USDC: "system:escrow_pool:usdc",
  FEES_USDC: "system:fees:usdc",
  FX_COUNTER_USDC: "system:fx_counter:usdc",
  EXTERNAL_WALLET_USDC: "system:external_wallet:usdc",
} as const;

export function userAccountCode(userId: string, bucket: "available" | "pending" | "withdrawal_hold" | "escrow_hold"): string {
  return `user:${userId}:usdc:${bucket}`;
}

export function agentAccountCode(agentId: string): string {
  return `agent:${agentId}:usdc:available`;
}

export class LedgerService {
  /**
   * Ensures a LedgerAccount exists and returns it.
   */
  static async ensureAccount(
    tx: LedgerTx,
    spec: {
      code: string;
      accountType: AccountType;
      currency: Currency;
      ownerUserId?: string | null;
      allowNegative?: boolean;
    }
  ) {
    return tx.ledgerAccount.upsert({
      where: { code: spec.code },
      create: {
        code: spec.code,
        accountType: spec.accountType,
        currency: spec.currency,
        ownerUserId: spec.ownerUserId ?? null,
        allowNegative: spec.allowNegative ?? false,
      },
      update: {},
    });
  }

  /**
   * Atomically posts a balanced double-entry journal inside an existing Prisma transaction.
   * - Validates SUM(DR) === SUM(CR) per currency
   * - Deduplicates strictly via idempotencyKey
   * - Acquires deterministic row locks (sorted by account code) to prevent deadlocks
   * - Prevents negative balances on user liability accounts (blocks concurrent double-spends!)
   */
  static async postJournal(tx: LedgerTx, input: PostJournalInput) {
    validateBalancedLines(input.lines);

    const existing = await tx.journalEntry.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { lines: { include: { account: true } } },
    });
    if (existing) {
      return { entry: existing, duplicate: true };
    }

    // Ensure all unique accounts exist in deterministic code order
    const uniqueSpecs = new Map<string, PostLineInput>();
    for (const line of input.lines) {
      if (!uniqueSpecs.has(line.accountCode)) {
        uniqueSpecs.set(line.accountCode, line);
      }
    }
    const sortedCodes = Array.from(uniqueSpecs.keys()).sort();

    for (const code of sortedCodes) {
      const spec = uniqueSpecs.get(code)!;
      await this.ensureAccount(tx, {
        code: spec.accountCode,
        accountType: spec.accountType,
        currency: spec.currency,
        ownerUserId: spec.ownerUserId,
        allowNegative: spec.allowNegative ?? spec.accountCode.startsWith("system:"),
      });
    }

    // Lock touched rows in ascending code order (deadlock-free on concurrent requests)
    if ("$queryRaw" in tx) {
      await tx.$queryRaw`
        SELECT id FROM "LedgerAccount"
        WHERE code IN (${Prisma.join(sortedCodes)})
        ORDER BY code ASC
        FOR UPDATE
      `;
    }

    const accounts = await tx.ledgerAccount.findMany({
      where: { code: { in: sortedCodes } },
    });
    const accountByCode = new Map(accounts.map((a) => [a.code, a]));

    // Compute aggregated net deltas per account and verify non-negative invariants
    const netDeltaByCode = new Map<string, bigint>();
    for (const line of input.lines) {
      const acc = accountByCode.get(line.accountCode)!;
      const delta = signedDelta(acc.accountType, line.direction, line.amount);
      netDeltaByCode.set(line.accountCode, (netDeltaByCode.get(line.accountCode) ?? 0n) + delta);
    }

    for (const [code, delta] of netDeltaByCode.entries()) {
      const acc = accountByCode.get(code)!;
      const nextBalance = acc.cachedBalance + delta;
      if (!acc.allowNegative && nextBalance < 0n) {
        throw new InsufficientFundsError(code, acc.cachedBalance, -delta);
      }
    }

    // Persist immutable JournalEntry + JournalLine rows
    const entry = await tx.journalEntry.create({
      data: {
        idempotencyKey: input.idempotencyKey,
        intentId: input.intentId ?? null,
        entryType: input.entryType,
        description: input.description,
        txHash: input.txHash ?? null,
        lines: {
          create: input.lines.map((line) => ({
            accountId: accountByCode.get(line.accountCode)!.id,
            direction: line.direction,
            amount: line.amount,
            currency: line.currency,
          })),
        },
      },
      include: { lines: { include: { account: true } } },
    });

    // Update materialized balance snapshots in the SAME transaction
    for (const code of sortedCodes) {
      const delta = netDeltaByCode.get(code) ?? 0n;
      const acc = accountByCode.get(code)!;
      await tx.ledgerAccount.update({
        where: { id: acc.id },
        data: {
          cachedBalance: { increment: delta },
          version: { increment: 1 },
        },
      });
    }

    return { entry, duplicate: false };
  }

  /**
   * Returns a user's atomic USDC balances broken down by ledger bucket.
   */
  static async getUserBalances(tx: LedgerTx, userId: string) {
    const codes = [
      userAccountCode(userId, "available"),
      userAccountCode(userId, "pending"),
      userAccountCode(userId, "withdrawal_hold"),
      userAccountCode(userId, "escrow_hold"),
    ];
    const rows = await tx.ledgerAccount.findMany({ where: { code: { in: codes } } });
    const byCode = new Map(rows.map((r) => [r.code, r.cachedBalance]));
    return {
      availableUsdc: byCode.get(codes[0]) ?? 0n,
      pendingUsdc: byCode.get(codes[1]) ?? 0n,
      withdrawalHoldUsdc: byCode.get(codes[2]) ?? 0n,
      escrowHoldUsdc: byCode.get(codes[3]) ?? 0n,
    };
  }

  /**
   * Computes total platform user liabilities directly from immutable journal accounts.
   */
  static async getTotalUserLiabilityUsdc(tx: LedgerTx): Promise<bigint> {
    const agg = await tx.ledgerAccount.aggregate({
      where: {
        currency: "USDC",
        accountType: "LIABILITY",
        code: { startsWith: "user:" },
      },
      _sum: { cachedBalance: true },
    });
    return agg._sum.cachedBalance ?? 0n;
  }

  static async getJournalsForIntent(tx: LedgerTx, intentId: string) {
    return tx.journalEntry.findMany({
      where: { intentId },
      orderBy: { createdAt: "asc" },
      include: { lines: { include: { account: true } } },
    });
  }
}
