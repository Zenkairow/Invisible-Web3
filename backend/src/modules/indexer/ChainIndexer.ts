import { prisma } from "../../db/prisma";
import { readOnChainSolvencyMetrics } from "../aa/BundlerClient";
import { LedgerService } from "../ledger/LedgerService";
import { EventHub } from "../sse/EventHub";
import { logger } from "../../utils/logger";
import { jsonSafe } from "../../utils/money";

export class SolvencyReconciler {
  private timer: NodeJS.Timeout | null = null;

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.runOnce().catch(() => {});
    this.timer = setInterval(() => {
      this.runOnce().catch((err) =>
        logger.warn("SolvencyReconciler error", { err: String(err) })
      );
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce() {
    const [chain, ledgerLiabilityUsdc] = await Promise.all([
      readOnChainSolvencyMetrics(),
      LedgerService.getTotalUserLiabilityUsdc(prisma),
    ]);

    const totalAssets = chain.vaultBalanceUsdc + chain.escrowBalanceUsdc;
    const reserveRatioBps =
      ledgerLiabilityUsdc === 0n
        ? 10_000
        : Number((totalAssets * 10_000n) / ledgerLiabilityUsdc);
    const isSolvent = totalAssets >= ledgerLiabilityUsdc;

    const snapshot = await prisma.solvencySnapshot.create({
      data: {
        vaultBalanceUsdc: chain.vaultBalanceUsdc,
        escrowBalanceUsdc: chain.escrowBalanceUsdc,
        ledgerLiabilityUsdc,
        reserveRatioBps,
        paymasterEthWei: chain.paymasterEthWei,
        isSolvent,
      },
    });

    if (!isSolvent) {
      await prisma.opsException.create({
        data: {
          category: "SOLVENCY_DRIFT",
          severity: "CRITICAL",
          summary: `On-chain reserve ratio dropped to ${(reserveRatioBps / 100).toFixed(2)}% (< 100%).`,
          details: jsonSafe({ totalAssets, ledgerLiabilityUsdc }) as any,
        },
      });
    }

    await EventHub.publish({
      type: "ops.solvency",
      data: {
        snapshot: jsonSafe(snapshot),
        remainingOutflowUsdc: chain.remainingOutflowUsdc.toString(),
        totalSponsoredOps: chain.totalSponsoredOps.toString(),
        simulated: chain.simulated,
      },
    });

    return snapshot;
  }
}
