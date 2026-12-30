import { ethers } from "ethers";
import { prisma } from "../../db/prisma";
import { getEnv } from "../../config/env";
import { getSepoliaProvider } from "../../utils/provider";
import {
  CREDENTIAL_REGISTRY_ABI,
  INVOICE_ESCROW_ABI,
  SETTLEMENT_VAULT_ABI,
  SPONSOR_PAYMASTER_ABI,
} from "../aa/abis";
import { readOnChainSolvencyMetrics } from "../aa/BundlerClient";
import { LedgerService } from "../ledger/LedgerService";
import { EventHub } from "../sse/EventHub";
import { logger } from "../../utils/logger";
import { computeGasInrPaisa, jsonSafe } from "../../utils/money";

export const INDEXER_CHUNK_SIZE = 500n;
export const INDEXER_CONFIRMATION_LAG = 2n;

export const INDEXED_EVENTS = [
  "DepositDispensed",
  "WithdrawalReceived",
  "WithdrawalRefunded",
  "EscrowFundedFromVault",
  "InvoiceFunded",
  "InvoiceReleased",
  "InvoiceRefunded",
  "UserOpSponsored",
  "CredentialIssued",
] as const;

interface ContractTarget {
  contractName: string;
  address: string;
  abi: readonly string[];
  events: readonly string[];
}

export class ChainEventIndexer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private warnedUnconfigured = false;

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.runOnce().catch((err) =>
      logger.warn("ChainEventIndexer initial tick error", { err: String(err) })
    );
    this.timer = setInterval(() => {
      if (!this.running) {
        this.runOnce().catch((err) =>
          logger.warn("ChainEventIndexer error", { err: String(err) })
        );
      }
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private getTargets(): ContractTarget[] {
    const env = getEnv();
    const candidates: ContractTarget[] = [
      {
        contractName: "SettlementVault",
        address: env.SETTLEMENT_VAULT_ADDRESS,
        abi: SETTLEMENT_VAULT_ABI,
        events: [
          "DepositDispensed",
          "WithdrawalReceived",
          "WithdrawalRefunded",
          "EscrowFundedFromVault",
        ],
      },
      {
        contractName: "InvoiceEscrow",
        address: env.INVOICE_ESCROW_ADDRESS,
        abi: INVOICE_ESCROW_ABI,
        events: ["InvoiceFunded", "InvoiceReleased", "InvoiceRefunded"],
      },
      {
        contractName: "SponsorPaymaster",
        address: env.SPONSOR_PAYMASTER_ADDRESS,
        abi: SPONSOR_PAYMASTER_ABI,
        events: ["UserOpSponsored"],
      },
      {
        contractName: "CredentialRegistry",
        address: env.CREDENTIAL_REGISTRY_ADDRESS,
        abi: CREDENTIAL_REGISTRY_ABI,
        events: ["CredentialIssued"],
      },
    ];
    return candidates.filter((t) => ethers.isAddress(t.address));
  }

  async runOnce(): Promise<{
    skipped: boolean;
    processedLogs: number;
    driftExceptions: number;
  }> {
    if (this.running) return { skipped: true, processedLogs: 0, driftExceptions: 0 };
    this.running = true;

    try {
      const env = getEnv();
      const targets = this.getTargets();
      if (targets.length === 0) {
        if (!this.warnedUnconfigured) {
          logger.info("ChainEventIndexer skipped — on-chain contract addresses unconfigured");
          this.warnedUnconfigured = true;
        }
        return { skipped: true, processedLogs: 0, driftExceptions: 0 };
      }

      const provider = getSepoliaProvider();
      const latestBlock = BigInt(await provider.getBlockNumber());
      const safeHead =
        latestBlock > INDEXER_CONFIRMATION_LAG ? latestBlock - INDEXER_CONFIRMATION_LAG : 0n;

      let processedLogs = 0;
      let driftExceptions = 0;

      for (const target of targets) {
        const result = await this.scanContract(provider, env.CHAIN_ID, env.DEFAULT_INR_PER_ETH, target, safeHead);
        processedLogs += result.processedLogs;
        driftExceptions += result.driftExceptions;
      }

      return { skipped: false, processedLogs, driftExceptions };
    } finally {
      this.running = false;
    }
  }

  private async scanContract(
    provider: ethers.AbstractProvider,
    chainId: number,
    inrPerEth: number,
    target: ContractTarget,
    safeHead: bigint
  ): Promise<{ processedLogs: number; driftExceptions: number }> {
    const cursor = await prisma.indexerCursor.findUnique({
      where: { chainId_contractName: { chainId, contractName: target.contractName } },
    });

    if (!cursor) {
      await prisma.indexerCursor.create({
        data: {
          chainId,
          contractName: target.contractName,
          lastBlock: safeHead,
        },
      });
      logger.info(`ChainEventIndexer initialized cursor for ${target.contractName}`, {
        chainId,
        lastBlock: safeHead.toString(),
      });
      return { processedLogs: 0, driftExceptions: 0 };
    }

    if (cursor.lastBlock >= safeHead) {
      return { processedLogs: 0, driftExceptions: 0 };
    }

    const iface = new ethers.Interface(target.abi);
    const topic0List = target.events
      .map((name) => iface.getEvent(name)?.topicHash)
      .filter((t): t is string => Boolean(t));

    let fromBlock = cursor.lastBlock + 1n;
    let processedLogs = 0;
    let driftExceptions = 0;

    while (fromBlock <= safeHead) {
      const toBlock =
        fromBlock + INDEXER_CHUNK_SIZE - 1n <= safeHead
          ? fromBlock + INDEXER_CHUNK_SIZE - 1n
          : safeHead;

      const logs = await provider.getLogs({
        address: target.address,
        fromBlock: Number(fromBlock),
        toBlock: Number(toBlock),
        topics: [topic0List],
      });

      for (const log of logs) {
        let parsed: ethers.LogDescription | null = null;
        try {
          parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
        } catch {
          continue;
        }
        if (!parsed) continue;
        const drift = await this.handleLog(parsed, log, inrPerEth);
        processedLogs += 1;
        if (drift) driftExceptions += 1;
      }

      await prisma.indexerCursor.upsert({
        where: { chainId_contractName: { chainId, contractName: target.contractName } },
        create: { chainId, contractName: target.contractName, lastBlock: toBlock },
        update: { lastBlock: toBlock },
      });

      fromBlock = toBlock + 1n;
    }

    return { processedLogs, driftExceptions };
  }

  private async flagDrift(params: {
    intentId?: string;
    summary: string;
    details: Record<string, unknown>;
  }): Promise<boolean> {
    if (params.intentId) {
      await prisma.opsException.upsert({
        where: { intentId: params.intentId },
        create: {
          intentId: params.intentId,
          category: "ONCHAIN_DRIFT",
          severity: "HIGH",
          summary: params.summary,
          details: jsonSafe(params.details) as any,
        },
        update: {
          category: "ONCHAIN_DRIFT",
          severity: "HIGH",
          summary: params.summary,
          details: jsonSafe(params.details) as any,
        },
      });
    } else {
      const existing = await prisma.opsException.findFirst({
        where: {
          category: "ONCHAIN_DRIFT",
          status: "OPEN",
          summary: params.summary,
        },
      });
      if (existing) return false;
      await prisma.opsException.create({
        data: {
          category: "ONCHAIN_DRIFT",
          severity: "HIGH",
          summary: params.summary,
          details: jsonSafe(params.details) as any,
        },
      });
    }

    await EventHub.publish({
      type: "ops.exception",
      intentId: params.intentId,
      data: { category: "ONCHAIN_DRIFT", summary: params.summary },
    });
    return true;
  }

  private async handleLog(
    parsed: ethers.LogDescription,
    log: ethers.Log,
    inrPerEth: number
  ): Promise<boolean> {
    const txHash = log.transactionHash;
    const blockNumber = BigInt(log.blockNumber);

    switch (parsed.name) {
      case "DepositDispensed": {
        const netAmount = BigInt(parsed.args.netAmount);
        const intent = await prisma.paymentIntent.findFirst({
          where: { txHash: { equals: txHash, mode: "insensitive" } },
        });
        if (!intent) return false;
        await prisma.paymentIntent.update({
          where: { id: intent.id },
          data: {
            blockNumber: intent.blockNumber ?? blockNumber,
            status: intent.status === "ONCHAIN_PENDING" ? "SETTLED" : intent.status,
          },
        });
        if (intent.cryptoAmountUsdc !== null && intent.cryptoAmountUsdc !== netAmount) {
          return this.flagDrift({
            intentId: intent.id,
            summary: `DepositDispensed amount mismatch on intent ${intent.id}.`,
            details: {
              txHash,
              ledgerAmountUsdc: intent.cryptoAmountUsdc,
              onChainNetAmount: netAmount,
            },
          });
        }
        return false;
      }

      case "WithdrawalReceived":
      case "WithdrawalRefunded":
      case "EscrowFundedFromVault": {
        const onChainAmount = BigInt(parsed.args.amount);
        const intent = await prisma.paymentIntent.findFirst({
          where: { txHash: { equals: txHash, mode: "insensitive" } },
        });
        if (!intent) return false;
        await prisma.paymentIntent.update({
          where: { id: intent.id },
          data: { blockNumber: intent.blockNumber ?? blockNumber },
        });
        if (intent.cryptoAmountUsdc !== null && intent.cryptoAmountUsdc !== onChainAmount) {
          return this.flagDrift({
            intentId: intent.id,
            summary: `${parsed.name} amount mismatch on intent ${intent.id}.`,
            details: {
              txHash,
              eventName: parsed.name,
              ledgerAmountUsdc: intent.cryptoAmountUsdc,
              onChainAmount,
            },
          });
        }
        return false;
      }

      case "InvoiceFunded": {
        const chainInvoiceId = String(parsed.args.invoiceId).toLowerCase();
        const payer = String(parsed.args.payer);
        const amount = BigInt(parsed.args.amount);
        const viaVault = Boolean(parsed.args.viaVault);
        const invoice = await prisma.invoice.findFirst({
          where: { chainInvoiceId: { equals: chainInvoiceId, mode: "insensitive" } },
        });
        if (!invoice) return false;

        if (invoice.amountUsdc !== amount) {
          return this.flagDrift({
            summary: `InvoiceFunded amount mismatch for invoice ${invoice.slug}.`,
            details: {
              txHash,
              invoiceId: invoice.id,
              chainInvoiceId,
              expectedUsdc: invoice.amountUsdc,
              onChainUsdc: amount,
            },
          });
        }

        const shouldTransition = invoice.status === "OPEN";
        await prisma.invoice.update({
          where: { id: invoice.id },
          data: {
            fundedTxHash: invoice.fundedTxHash ?? txHash,
            payerAddress: invoice.payerAddress ?? payer,
            fundingRail: invoice.fundingRail ?? (viaVault ? "UPI_AUTO" : "DIRECT_WALLET"),
            status: shouldTransition ? "FUNDED" : invoice.status,
          },
        });
        if (shouldTransition) {
          await EventHub.publish({
            type: "invoice.updated",
            publicSlug: invoice.slug,
            userId: invoice.payeeUserId,
            data: {
              invoiceId: invoice.id,
              slug: invoice.slug,
              status: "FUNDED",
              fundingRail: viaVault ? "UPI_AUTO" : "DIRECT_WALLET",
              fundedTxHash: txHash,
            },
          });
        }
        return false;
      }

      case "InvoiceReleased": {
        const chainInvoiceId = String(parsed.args.invoiceId).toLowerCase();
        const invoice = await prisma.invoice.findFirst({
          where: { chainInvoiceId: { equals: chainInvoiceId, mode: "insensitive" } },
        });
        if (!invoice) return false;
        if (invoice.status === "OPEN" || invoice.status === "DISPUTED" || invoice.status === "REFUNDED") {
          return this.flagDrift({
            summary: `InvoiceReleased observed for invoice ${invoice.slug} in status ${invoice.status}.`,
            details: { txHash, invoiceId: invoice.id, dbStatus: invoice.status },
          });
        }
        await prisma.invoice.update({
          where: { id: invoice.id },
          data: {
            releasedTxHash: invoice.releasedTxHash ?? txHash,
            status: "RELEASED",
          },
        });
        if (invoice.status !== "RELEASED") {
          await EventHub.publish({
            type: "invoice.updated",
            publicSlug: invoice.slug,
            userId: invoice.payeeUserId,
            data: {
              invoiceId: invoice.id,
              slug: invoice.slug,
              status: "RELEASED",
              releasedTxHash: txHash,
            },
          });
        }
        return false;
      }

      case "InvoiceRefunded": {
        const chainInvoiceId = String(parsed.args.invoiceId).toLowerCase();
        const invoice = await prisma.invoice.findFirst({
          where: { chainInvoiceId: { equals: chainInvoiceId, mode: "insensitive" } },
        });
        if (!invoice) return false;
        if (invoice.status === "RELEASED" || invoice.status === "OPEN") {
          return this.flagDrift({
            summary: `InvoiceRefunded observed for invoice ${invoice.slug} in status ${invoice.status}.`,
            details: { txHash, invoiceId: invoice.id, dbStatus: invoice.status },
          });
        }
        if (invoice.status !== "REFUNDED") {
          await prisma.invoice.update({
            where: { id: invoice.id },
            data: { status: "REFUNDED" },
          });
          await EventHub.publish({
            type: "invoice.updated",
            publicSlug: invoice.slug,
            userId: invoice.payeeUserId,
            data: {
              invoiceId: invoice.id,
              slug: invoice.slug,
              status: "REFUNDED",
              refundTxHash: txHash,
            },
          });
        }
        return false;
      }

      case "UserOpSponsored": {
        const actualGasCost = BigInt(parsed.args.actualGasCost);
        const intent = await prisma.paymentIntent.findFirst({
          where: { txHash: { equals: txHash, mode: "insensitive" } },
        });
        if (!intent) return false;
        const gasPaidInrPaisa = computeGasInrPaisa(actualGasCost, inrPerEth);
        await prisma.paymentIntent.update({
          where: { id: intent.id },
          data: {
            blockNumber: intent.blockNumber ?? blockNumber,
            gasPaidWei: actualGasCost,
            gasPaidInrPaisa,
          },
        });
        return false;
      }

      case "CredentialIssued": {
        const rawTokenId = BigInt(parsed.args.tokenId);
        if (rawTokenId > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        const tokenId = Number(rawTokenId);
        const cred = await prisma.credential.findFirst({
          where: {
            OR: [{ tokenId }, { mintTxHash: { equals: txHash, mode: "insensitive" } }],
          },
        });
        if (!cred) return false;
        await prisma.credential.update({
          where: { id: cred.id },
          data: { mintTxHash: cred.mintTxHash ?? txHash },
        });
        return false;
      }

      default:
        return false;
    }
  }
}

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
