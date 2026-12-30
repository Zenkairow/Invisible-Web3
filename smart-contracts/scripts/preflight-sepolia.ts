import { ethers } from "ethers";
import * as dotenv from "dotenv";

dotenv.config();

const DEFAULT_SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
const DEFAULT_EP_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CIRCLE_SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const SEPOLIA_CHAIN_ID = 11155111n;
const MIN_DEPLOYER_ETH = ethers.parseEther("0.1");

// Canonical Hardhat default private keys (strictly forbidden for Sepolia deploys)
const BANNED_HARDHAT_KEYS = new Set([
  "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
]);

type Status = "PASS" | "WARN" | "FAIL";

interface CheckResult {
  status: Status;
  label: string;
  detail: string;
}

const results: CheckResult[] = [];

function record(status: Status, label: string, detail: string) {
  results.push({ status, label, detail });
  console.log(`[${status}] ${label}: ${detail}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(msg)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function checkChecksummedAddress(label: string, raw: string | undefined, fallback?: string): boolean {
  const value = raw?.trim();
  if (!value) {
    if (fallback) {
      record("WARN", label, `unset (will default to ${fallback})`);
      return true;
    }
    record("FAIL", label, "missing required address");
    return false;
  }
  try {
    const checksummed = ethers.getAddress(value);
    if (checksummed !== value) {
      record("FAIL", label, `not EIP-55 checksummed (expected ${checksummed})`);
      return false;
    }
    record("PASS", label, checksummed);
    return true;
  } catch {
    record("FAIL", label, "invalid Ethereum address format");
    return false;
  }
}

async function main() {
  console.log("Invisible Web3 v2 — Sepolia Deploy Preflight Checklist\n");

  // 1) USDC_MODE
  const usdcMode = (process.env.USDC_MODE || "test").trim().toLowerCase();
  if (usdcMode === "test" || usdcMode === "circle") {
    record("PASS", "USDC_MODE", usdcMode);
  } else {
    record("FAIL", "USDC_MODE", `invalid value "${usdcMode}" (expected "test" or "circle")`);
  }

  if (usdcMode === "circle") {
    checkChecksummedAddress(
      "CIRCLE_SEPOLIA_USDC_ADDRESS",
      process.env.CIRCLE_SEPOLIA_USDC_ADDRESS || CIRCLE_SEPOLIA_USDC
    );
  }

  checkChecksummedAddress(
    "ENTRY_POINT_V07_ADDRESS",
    process.env.ENTRY_POINT_V07_ADDRESS || DEFAULT_EP_V07
  );

  // 2) DEPLOYER_PRIVATE_KEY (NEVER log the key value or prefix!)
  const rawKey = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
  let deployerAddress: string | null = null;
  if (!rawKey) {
    record("FAIL", "DEPLOYER_PRIVATE_KEY", "not set in smart-contracts/.env");
  } else {
    const hexBody = rawKey.toLowerCase().startsWith("0x") ? rawKey.slice(2) : rawKey;
    if (!/^[0-9a-fA-F]{64}$/.test(hexBody)) {
      record("FAIL", "DEPLOYER_PRIVATE_KEY", "invalid format (expected 64 hex chars)");
    } else if (BANNED_HARDHAT_KEYS.has(hexBody.toLowerCase())) {
      record(
        "FAIL",
        "DEPLOYER_PRIVATE_KEY",
        "SECURITY ERROR — matches a banned Hardhat default key"
      );
    } else {
      try {
        const wallet = new ethers.Wallet(`0x${hexBody}`);
        deployerAddress = wallet.address;
        record("PASS", "DEPLOYER_PRIVATE_KEY", `set & non-Hardhat (deployer=${deployerAddress})`);
      } catch {
        record("FAIL", "DEPLOYER_PRIVATE_KEY", "failed to derive wallet address");
      }
    }
  }

  // 3) Role addresses (must be checksummed when explicitly set)
  const roleFallback = deployerAddress ?? "deployer address";
  checkChecksummedAddress(
    "VERIFYING_SIGNER_ADDRESS",
    process.env.VERIFYING_SIGNER_ADDRESS,
    roleFallback
  );
  checkChecksummedAddress(
    "SETTLEMENT_OPERATOR_ADDRESS",
    process.env.SETTLEMENT_OPERATOR_ADDRESS,
    roleFallback
  );
  checkChecksummedAddress(
    "CREDENTIAL_ISSUER_ADDRESS",
    process.env.CREDENTIAL_ISSUER_ADDRESS,
    roleFallback
  );
  checkChecksummedAddress("PAUSER_ADDRESS", process.env.PAUSER_ADDRESS, roleFallback);

  // 4) Etherscan API key (optional for deploy, required for verify:sepolia)
  if ((process.env.ETHERSCAN_API_KEY || "").trim().length > 0) {
    record("PASS", "ETHERSCAN_API_KEY", "configured (value redacted)");
  } else {
    record("WARN", "ETHERSCAN_API_KEY", "unset (deploy works, verify:sepolia requires it)");
  }

  // 5) RPC connectivity & chainId
  const rpcUrl = (process.env.SEPOLIA_RPC_URL || DEFAULT_SEPOLIA_RPC_URL).trim();
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  let rpcOk = false;
  try {
    const net = await withTimeout(provider.getNetwork(), 8_000, "RPC getNetwork timed out");
    const blockNumber = await withTimeout(
      provider.getBlockNumber(),
      8_000,
      "RPC getBlockNumber timed out"
    );
    if (net.chainId === SEPOLIA_CHAIN_ID) {
      rpcOk = true;
      record("PASS", "SEPOLIA_RPC_URL", `connected (chainId=${net.chainId}, block=${blockNumber})`);
    } else {
      record("FAIL", "SEPOLIA_RPC_URL", `unexpected chainId=${net.chainId} (expected 11155111)`);
    }
  } catch (err: any) {
    record("FAIL", "SEPOLIA_RPC_URL", `unreachable (${String(err?.message ?? err)})`);
  }

  // 6) Deployer balance >= 0.1 SepoliaETH
  if (!deployerAddress) {
    record("FAIL", "DEPLOYER_BALANCE", "skipped — valid DEPLOYER_PRIVATE_KEY required");
  } else if (!rpcOk) {
    record("FAIL", "DEPLOYER_BALANCE", "skipped — Sepolia RPC unreachable");
  } else {
    try {
      const balance = await withTimeout(
        provider.getBalance(deployerAddress),
        8_000,
        "RPC getBalance timed out"
      );
      const formatted = ethers.formatEther(balance);
      if (balance >= MIN_DEPLOYER_ETH) {
        record("PASS", "DEPLOYER_BALANCE", `${formatted} ETH (>= 0.1 ETH required)`);
      } else {
        record("FAIL", "DEPLOYER_BALANCE", `${formatted} ETH (< 0.1 ETH required)`);
      }
    } catch (err: any) {
      record("FAIL", "DEPLOYER_BALANCE", `lookup failed (${String(err?.message ?? err)})`);
    }
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const warned = results.filter((r) => r.status === "WARN").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  console.log(`\nSummary: ${passed} passed, ${warned} warnings, ${failed} failed.`);

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Preflight error:", err?.message ?? err);
  process.exit(1);
});
