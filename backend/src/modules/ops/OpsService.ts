import { prisma } from "../../db/prisma";
import { readOnChainSolvencyMetrics } from "../aa/BundlerClient";
import { LedgerService } from "../ledger/LedgerService";
import {
  CIRCUIT_BREAKER_KEY,
  CircuitBreakers,
  getCircuitBreakers,
} from "../intents/IntentService";
import { jsonSafe } from "../../utils/money";

export class OpsService {
  static async getOverview() {
    const [chain, liabilityUsdc, exceptions, breakers, auditLogs, intentsCount, sponsoredAgg] =
      await Promise.all([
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
        totalSponsoredOps: Math.max(Number(chain.totalSponsoredOps), sponsoredAgg._count.id),
        totalGasSponsoredWei: sponsoredAgg._sum.gasPaidWei ?? 0n,
        totalGasSponsoredInrPaisa: sponsoredAgg._sum.gasPaidInrPaisa ?? 0n,
        avgGasPerOpInrPaisa:
          sponsoredAgg._count.id > 0
            ? Number(sponsoredAgg._sum.gasPaidInrPaisa ?? 0n) / sponsoredAgg._count.id
            : 0,
      },
      metrics: {
        totalIntents: intentsCount,
        openExceptions: exceptions.filter((e) => e.status === "OPEN").length,
      },
      circuitBreakers: breakers,
      exceptions,
      auditLogs,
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
}
