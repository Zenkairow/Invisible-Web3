import { ethers } from "ethers";
import { getEnv, hasOnChainConfig } from "../../config/env";
import { prisma } from "../../db/prisma";
import { getSingleJsonRpcProvider } from "../../utils/provider";
import { getFxRates } from "../fx/FxPriceService";
import { readOnChainSolvencyMetrics } from "../aa/BundlerClient";
import { PAYMASTER_LOW_ETH_THRESHOLD_WEI } from "../ops/OpsService";

export interface ReadinessStatus {
  ok: boolean;
  db: "connected" | "error";
  rpc: "connected" | "skipped" | "error";
  contractsConfigured: boolean;
  railMode: string;
  usdcMode: string;
  fxSource: "live" | "fallback";
  cookieSameSite: string;
  uptimeSec: number;
  timestamp: string;
}

export interface PreflightCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

export interface OpsPreflightResult {
  checks: PreflightCheckItem[];
  readyForProd: boolean;
}

const RPC_CHECK_TIMEOUT_MS = 2500;

async function checkRpcConnectivity(): Promise<"connected" | "skipped" | "error"> {
  const env = getEnv();
  const anyContractConfigured = [
    env.ACCOUNT_FACTORY_ADDRESS,
    env.SPONSOR_PAYMASTER_ADDRESS,
    env.SETTLEMENT_VAULT_ADDRESS,
    env.INVOICE_ESCROW_ADDRESS,
    env.CREDENTIAL_REGISTRY_ADDRESS,
    env.USDC_ADDRESS,
  ].some((addr) => ethers.isAddress(addr));

  if (env.NODE_ENV === "test" || !anyContractConfigured || !env.SEPOLIA_RPC_URL) {
    return "skipped";
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const provider = getSingleJsonRpcProvider();
    await Promise.race([
      provider.getBlockNumber(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("RPC check timeout")), RPC_CHECK_TIMEOUT_MS);
      }),
    ]);
    return "connected";
  } catch {
    return "error";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class HealthService {
  static async getReadiness(): Promise<ReadinessStatus> {
    const env = getEnv();

    let db: "connected" | "error" = "connected";
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      db = "error";
    }

    const [rpc, fx] = await Promise.all([checkRpcConnectivity(), getFxRates()]);

    return {
      ok: db === "connected",
      db,
      rpc,
      contractsConfigured: hasOnChainConfig(),
      railMode: env.FIAT_RAIL_MODE,
      usdcMode: env.USDC_MODE,
      fxSource: fx.source,
      cookieSameSite: env.COOKIE_SAME_SITE,
      uptimeSec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Non-secret launch-readiness checklist for OPS_ADMIN & Founder Sandbox.
   * Never returns secret values, passwords, or private keys.
   */
  static async getOpsPreflight(): Promise<OpsPreflightResult> {
    const env = getEnv();
    const checks: PreflightCheckItem[] = [];

    // 1. Database connectivity
    let dbOk = false;
    try {
      await prisma.$queryRaw`SELECT 1`;
      dbOk = true;
    } catch {
      dbOk = false;
    }
    checks.push({
      id: "database",
      label: "PostgreSQL Database",
      status: dbOk ? "pass" : "fail",
      detail: dbOk ? "Connected (SELECT 1 succeeded)" : "Database unreachable",
    });

    // 2. Environment secrets configured (length check only — never reveals values)
    const secretsOk =
      env.JWT_ACCESS_SECRET.length >= 16 &&
      env.OTP_PEPPER.length >= 16 &&
      env.SESSION_KEY_ENCRYPTION_KEY.length >= 32 &&
      env.WEBHOOK_HMAC_SECRET.length >= 16;
    checks.push({
      id: "envSecretsConfigured",
      label: "Cryptographic Secrets",
      status: secretsOk ? "pass" : "fail",
      detail: secretsOk
        ? "All 4 auth/encryption/webhook secrets meet length requirements"
        : "One or more required secrets are missing or too short",
    });

    // 3. No banned Hardhat default keys (getEnv() already rejects them on load)
    checks.push({
      id: "noBannedHardhatKeys",
      label: "No Hardhat Default Keys",
      status: "pass",
      detail: "Configured signer keys passed Hardhat default ban-list",
    });

    // 4. Cross-origin refresh cookie posture
    const cookieStatus: PreflightCheckItem["status"] =
      env.COOKIE_SAME_SITE === "none"
        ? "pass"
        : env.NODE_ENV === "production"
          ? "fail"
          : "warn";
    checks.push({
      id: "cookieSameSite",
      label: "Cross-Origin Auth Cookie",
      status: cookieStatus,
      detail:
        env.COOKIE_SAME_SITE === "none"
          ? "COOKIE_SAME_SITE=none with Secure enabled (ready for Vercel <-> Railway)"
          : `COOKIE_SAME_SITE=${env.COOKIE_SAME_SITE} (set "none" for cross-origin production)`,
    });

    // 5. Sepolia contract deployment addresses
    const contractsOk = hasOnChainConfig();
    checks.push({
      id: "sepoliaContracts",
      label: "Sepolia Smart Contracts",
      status: contractsOk ? "pass" : "warn",
      detail: contractsOk
        ? `All 6 contract addresses configured (chainId=${env.CHAIN_ID})`
        : "Contract addresses not fully configured (running in simulated local/sandbox mode)",
    });

    // 6. Fiat rail mode
    const liveFiat = env.FIAT_RAIL_MODE === "razorpayx";
    checks.push({
      id: "fiatRailMode",
      label: "Fiat Payment Rail",
      status: liveFiat ? "pass" : "warn",
      detail: liveFiat
        ? "Live RazorpayX rail configured"
        : "Sandbox HMAC auto-settling rail active (swap to razorpayx for live INR)",
    });

    // 7. Email delivery mode
    const liveEmail = env.EMAIL_MODE !== "log";
    checks.push({
      id: "emailMode",
      label: "Transactional Email",
      status: liveEmail ? "pass" : "warn",
      detail: liveEmail
        ? `EMAIL_MODE=${env.EMAIL_MODE} configured`
        : "EMAIL_MODE=log active (configure resend or smtp for production OTP delivery)",
    });

    // 8. ERC-4337 bundler mode
    const externalBundler = Boolean(env.BUNDLER_RPC_URL && env.BUNDLER_RPC_URL.trim() !== "");
    checks.push({
      id: "bundlerMode",
      label: "ERC-4337 Bundler",
      status: externalBundler ? "pass" : "warn",
      detail: externalBundler
        ? "External ERC-4337 bundler RPC configured"
        : "Using nonce-locked ManagedRelayerFallback (set BUNDLER_RPC_URL for Pimlico/Alchemy)",
    });

    // 9. Paymaster ETH runway (>= 0.05 ETH)
    try {
      const chain = await readOnChainSolvencyMetrics();
      const ethFormatted = Number(ethers.formatEther(chain.paymasterEthWei)).toFixed(4);
      const lowEth = chain.paymasterEthWei < PAYMASTER_LOW_ETH_THRESHOLD_WEI;
      checks.push({
        id: "paymasterEth",
        label: "SponsorPaymaster ETH Balance",
        status: lowEth ? "warn" : "pass",
        detail: `${ethFormatted} ETH${chain.simulated ? " (simulated)" : ""}${lowEth ? " — below 0.05 ETH alert threshold" : ""}`,
      });
    } catch {
      checks.push({
        id: "paymasterEth",
        label: "SponsorPaymaster ETH Balance",
        status: "warn",
        detail: "Unable to query Paymaster deposit on-chain",
      });
    }

    return {
      checks,
      readyForProd: checks.every((c) => c.status === "pass"),
    };
  }
}
