import { ethers } from "ethers";
import { getEnv, hasOnChainConfig } from "../config/env";
import { prisma } from "../db/prisma";
import { getSingleJsonRpcProvider } from "../utils/provider";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

async function main() {
  const results: CheckResult[] = [];
  const record = (name: string, ok: boolean, detail: string, required = true) => {
    results.push({ name, ok, detail, required });
    const badge = ok ? "PASS" : required ? "FAIL" : "WARN";
    console.log(`[${badge}] ${name}: ${detail}`);
  };

  let env: ReturnType<typeof getEnv>;
  try {
    env = getEnv();
    record("Env schema & banned Hardhat key check", true, `NODE_ENV=${env.NODE_ENV}, CHAIN_ID=${env.CHAIN_ID}`);
  } catch (err) {
    record(
      "Env schema & banned Hardhat key check",
      false,
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  }

  // Production cookie & secret presence check (never prints secret values!)
  if (env.NODE_ENV === "production") {
    record(
      "Cross-origin cookie (COOKIE_SAME_SITE=none)",
      env.COOKIE_SAME_SITE === "none",
      `COOKIE_SAME_SITE=${env.COOKIE_SAME_SITE}`
    );
    const secretChecks = [
      ["JWT_ACCESS_SECRET", env.JWT_ACCESS_SECRET.length >= 16],
      ["OTP_PEPPER", env.OTP_PEPPER.length >= 16],
      ["SESSION_KEY_ENCRYPTION_KEY", env.SESSION_KEY_ENCRYPTION_KEY.length >= 32],
      ["WEBHOOK_HMAC_SECRET", env.WEBHOOK_HMAC_SECRET.length >= 16],
    ] as const;
    for (const [label, ok] of secretChecks) {
      record(`Production secret ${label}`, ok, ok ? "set (redacted)" : "missing or too short");
    }
  } else {
    record(
      "Cross-origin cookie config",
      true,
      `COOKIE_SAME_SITE=${env.COOKIE_SAME_SITE} (non-production)`,
      false
    );
  }

  // Validate any configured contract addresses are checksum-parseable Ethereum addresses
  const configuredAddresses = [
    ["ACCOUNT_FACTORY_ADDRESS", env.ACCOUNT_FACTORY_ADDRESS],
    ["SPONSOR_PAYMASTER_ADDRESS", env.SPONSOR_PAYMASTER_ADDRESS],
    ["SETTLEMENT_VAULT_ADDRESS", env.SETTLEMENT_VAULT_ADDRESS],
    ["INVOICE_ESCROW_ADDRESS", env.INVOICE_ESCROW_ADDRESS],
    ["CREDENTIAL_REGISTRY_ADDRESS", env.CREDENTIAL_REGISTRY_ADDRESS],
    ["USDC_ADDRESS", env.USDC_ADDRESS],
  ].filter(([, addr]) => Boolean(addr && addr.trim() !== ""));

  for (const [name, addr] of configuredAddresses) {
    const valid = ethers.isAddress(addr);
    record(`Address format ${name}`, valid, valid ? addr : "invalid address format");
  }

  // Database reachability
  try {
    await prisma.$queryRaw`SELECT 1`;
    record("PostgreSQL reachability", true, "SELECT 1 succeeded");
  } catch (err) {
    record(
      "PostgreSQL reachability",
      false,
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    await prisma.$disconnect().catch(() => {});
  }

  // Sepolia RPC reachability (required when any contract address is configured)
  const rpcRequired = configuredAddresses.length > 0 || hasOnChainConfig();
  if (env.SEPOLIA_RPC_URL) {
    try {
      const provider = getSingleJsonRpcProvider();
      const [network, blockNumber] = await Promise.all([
        provider.getNetwork(),
        provider.getBlockNumber(),
      ]);
      const chainMatch = Number(network.chainId) === env.CHAIN_ID;
      record(
        "Sepolia RPC connectivity",
        chainMatch,
        `chainId=${network.chainId.toString()} block=${blockNumber}`,
        rpcRequired
      );
    } catch (err) {
      record(
        "Sepolia RPC connectivity",
        false,
        err instanceof Error ? err.message : String(err),
        rpcRequired
      );
    }
  } else {
    record("Sepolia RPC connectivity", false, "SEPOLIA_RPC_URL unset", rpcRequired);
  }

  const failedRequired = results.filter((r) => r.required && !r.ok);
  console.log(
    `\nPreflight summary: ${results.filter((r) => r.ok).length}/${results.length} passed, ${failedRequired.length} required failed.`
  );
  process.exit(failedRequired.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Preflight fatal error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
