import { ethers } from "ethers";
import { prisma } from "../../db/prisma";
import { readOnChainSolvencyMetrics } from "../aa/BundlerClient";
import { LedgerService } from "../ledger/LedgerService";
import {
  CIRCUIT_BREAKER_KEY,
  CircuitBreakers,
  getCircuitBreakers,
} from "../intents/IntentService";
import { buildCsv, escapeCsvCell } from "../../utils/csv";
import { jsonSafe } from "../../utils/money";

export { escapeCsvCell };
export const PAYMASTER_LOW_ETH_THRESHOLD_WEI = ethers.parseEther("0.05");

export class OpsService {
  static async getOverview() {
    const [
      chain,
      liabilityUsdc,
      exceptions,
      breakers,
      auditLogs,
      webhookReceipts,
      solvencyHistory,
      intentsCount,
      sponsoredAgg,
    ] = await Promise.all([
      readOnChainSolvencyMetrics(),
      LedgerService.getTotalUserLiabilityUsdc(prisma),
      prisma.opsException.findMany({
        orderBy: { createdAt: "desc" },
        take: 50,
        include: {
          intent: { select: { id: true, kind: true, status: true, cryptoAmountUsdc: true, utrRef: true } },
        },
      }),
      getCircuitBreakers(),
      prisma.auditLog.findMany({
        orderBy: { createdAt: "desc" },
        take: 40,
        include: { actor: { select: { email: true, fullName: true, role: true } } },
      }),
      prisma.webhookReceipt.findMany({
        orderBy: { createdAt: "desc" },
        take: 30,
      }),
      prisma.solvencySnapshot.findMany({
        orderBy: { createdAt: "desc" },
        take: 20,
      }),
      prisma.paymentIntent.count(),
      prisma.paymentIntent.aggregate({
        _sum: { gasPaidWei: true, gasPaidInrPaisa: true },
        _count: { id: true },
        where: { userOpHash: { not: null } },
      }),
    ]);

    const totalAssets = chain.vaultBalanceUsdc + chain.escrowBalanceUsdc;
    const reserveRatioBps =
      liabilityUsdc === 0n ? 10_000 : Number((totalAssets * 10_000n) / liabilityUsdc);
    const paymasterLowEthAlert = chain.paymasterEthWei < PAYMASTER_LOW_ETH_THRESHOLD_WEI;

    return jsonSafe({
      solvency: {
        vaultBalanceUsdc: chain.vaultBalanceUsdc,
        escrowBalanceUsdc: chain.escrowBalanceUsdc,
        totalAssetsUsdc: totalAssets,
        ledgerLiabilityUsdc: liabilityUsdc,
        reserveRatioBps,
        isSolvent: totalAssets >= liabilityUsdc,
        remainingDailyOutflowUsdc: chain.remainingOutflowUsdc,
        simulatedChain: chain.simulated,
      },
      paymaster: {
        depositEthWei: chain.paymasterEthWei,
        lowEthAlert: paymasterLowEthAlert,
        totalSponsoredOps: Math.max(Number(chain.totalSponsoredOps), sponsoredAgg._count.id),
        totalGasSponsoredWei: sponsoredAgg._sum.gasPaidWei ?? 0n,
        totalGasSponsoredInrPaisa: sponsoredAgg._sum.gasPaidInrPaisa ?? 0n,
        avgGasPerOpInrPaisa:
          sponsoredAgg._count.id > 0
            ? Number(sponsoredAgg._sum.gasPaidInrPaisa ?? 0n) / sponsoredAgg._count.id
            : 0,
      },
      paymasterLowEthAlert,
      metrics: {
        totalIntents: intentsCount,
        openExceptions: exceptions.filter((e) => e.status === "OPEN").length,
      },
      circuitBreakers: breakers,
      exceptions,
      webhookReceipts,
      solvencyHistory,
      auditLogs,
    });
  }

  static async getWebhooks(params: {
    page: number;
    limit: number;
    status?: string;
    provider?: string;
  }) {
    const page = Math.max(1, params.page);
    const limit = Math.min(100, Math.max(1, params.limit));
    const where: Record<string, string> = {};
    if (params.status) where.status = params.status;
    if (params.provider) where.provider = params.provider;

    const [items, total] = await Promise.all([
      prisma.webhookReceipt.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.webhookReceipt.count({ where }),
    ]);

    return jsonSafe({
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  }

  static async updateCircuitBreakers(
    patch: Partial<CircuitBreakers>,
    actorId: string,
    ipAddress?: string
  ) {
    const current = await getCircuitBreakers();
    const next: CircuitBreakers = { ...current, ...patch };
    await prisma.$transaction([
      prisma.systemConfig.upsert({
        where: { key: CIRCUIT_BREAKER_KEY },
        create: { key: CIRCUIT_BREAKER_KEY, value: next as any, updatedBy: actorId },
        update: { value: next as any, updatedBy: actorId },
      }),
      prisma.auditLog.create({
        data: {
          actorId,
          action: "CIRCUIT_BREAKER_UPDATED",
          targetType: "SYSTEM_CONFIG",
          targetId: CIRCUIT_BREAKER_KEY,
          details: { previous: current, next } as any,
          ipAddress,
        },
      }),
    ]);
    return next;
  }

  static async resolveException(
    exceptionId: string,
    resolution: string,
    actorId: string,
    ipAddress?: string
  ) {
    const updated = await prisma.$transaction([
      prisma.opsException.update({
        where: { id: exceptionId },
        data: {
          status: "RESOLVED",
          resolution,
          resolvedBy: actorId,
          resolvedAt: new Date(),
        },
      }),
      prisma.auditLog.create({
        data: {
          actorId,
          action: "EXCEPTION_RESOLVED",
          targetType: "OPS_EXCEPTION",
          targetId: exceptionId,
          details: { resolution },
          ipAddress,
        },
      }),
    ]);
    return jsonSafe(updated[0]);
  }

  static async exportAuditCsv(): Promise<string> {
    const rows = await prisma.auditLog.findMany({
      orderBy: { createdAt: "desc" },
      take: 1000,
      include: { actor: { select: { email: true, fullName: true, role: true } } },
    });

    return buildCsv(
      [
        "id",
        "createdAt",
        "action",
        "targetType",
        "targetId",
        "actorEmail",
        "actorRole",
        "ipAddress",
        "details",
      ],
      rows.map((r) => [
        r.id,
        r.createdAt,
        r.action,
        r.targetType,
        r.targetId ?? "",
        r.actor?.email ?? "",
        r.actor?.role ?? "",
        r.ipAddress ?? "",
        r.details ?? "",
      ])
    );
  }

  static async exportLedgerCsv(): Promise<string> {
    const rows = await prisma.journalLine.findMany({
      orderBy: { createdAt: "desc" },
      take: 2000,
      include: { entry: true, account: true },
    });

    return buildCsv(
      [
        "entryId",
        "createdAt",
        "entryType",
        "idempotencyKey",
        "intentId",
        "accountCode",
        "accountType",
        "direction",
        "currency",
        "amountAtomic",
        "txHash",
        "description",
      ],
      rows.map((line) => [
        line.entryId,
        line.createdAt,
        line.entry.entryType,
        line.entry.idempotencyKey,
        line.entry.intentId ?? "",
        line.account.code,
        line.account.accountType,
        line.direction,
        line.currency,
        line.amount,
        line.entry.txHash ?? "",
        line.entry.description,
      ])
    );
  }
}
