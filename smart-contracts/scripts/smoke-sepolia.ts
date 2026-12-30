import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";

dotenv.config();

const DEFAULT_SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
const SEPOLIA_CHAIN_ID = 11155111n;
const ERC5192_INTERFACE_ID = "0xb45a3c0e";
const MAX_FEE_BPS = 500n;

interface DeploymentManifest {
  network: string;
  chainId: number;
  addresses: {
    entryPoint: string;
    usdc: string;
    accountFactory: string;
    sponsorPaymaster: string;
    settlementVault: string;
    invoiceEscrow: string;
    credentialRegistry: string;
  };
}

interface CheckRow {
  check: string;
  status: "PASS" | "FAIL";
  detail: string;
}

const PAYMASTER_ABI = ["function getDeposit() view returns (uint256)"];
const VAULT_ABI = ["function vaultBalance() view returns (uint256)"];
const ESCROW_ABI = [
  "function VAULT_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function protocolFeeBps() view returns (uint16)",
];
const CREDS_ABI = ["function supportsInterface(bytes4 interfaceId) view returns (bool)"];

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

function printTable(rows: CheckRow[]) {
  const nameWidth = Math.max(5, ...rows.map((r) => r.check.length));
  const line = `${"-".repeat(nameWidth)}-+--------+-${"-".repeat(52)}`;
  console.log(`${"Check".padEnd(nameWidth)} | Status | Detail`);
  console.log(line);
  for (const r of rows) {
    console.log(`${r.check.padEnd(nameWidth)} | ${r.status.padEnd(6)} | ${r.detail}`);
  }
}

async function main() {
  const manifestPath = path.join(__dirname, "..", "deployments", "sepolia.json");
  if (!fs.existsSync(manifestPath)) {
    console.error(
      `[FAIL] Missing deployment manifest at ${manifestPath}. Run \`npm run deploy:sepolia\` first.`
    );
    process.exit(1);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as DeploymentManifest;
  const { addresses } = manifest;
  const rows: CheckRow[] = [];

  const record = (check: string, ok: boolean, detail: string) => {
    rows.push({ check, status: ok ? "PASS" : "FAIL", detail });
  };

  const rpcUrl = (process.env.SEPOLIA_RPC_URL || DEFAULT_SEPOLIA_RPC_URL).trim();
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  try {
    const net = await withTimeout(provider.getNetwork(), 8_000, "RPC getNetwork timed out");
    const block = await withTimeout(provider.getBlockNumber(), 8_000, "RPC getBlockNumber timed out");
    record(
      "RPC network",
      net.chainId === SEPOLIA_CHAIN_ID,
      `chainId=${net.chainId}, block=${block}`
    );
    if (net.chainId !== SEPOLIA_CHAIN_ID) {
      printTable(rows);
      process.exit(1);
    }
  } catch (err: any) {
    record("RPC network", false, `unreachable (${String(err?.message ?? err)})`);
    printTable(rows);
    process.exit(1);
  }

  // 1) Bytecode check across all 7 contract addresses
  const entries: Array<[string, string]> = [
    ["bytecode:entryPoint", addresses.entryPoint],
    ["bytecode:usdc", addresses.usdc],
    ["bytecode:accountFactory", addresses.accountFactory],
    ["bytecode:sponsorPaymaster", addresses.sponsorPaymaster],
    ["bytecode:settlementVault", addresses.settlementVault],
    ["bytecode:invoiceEscrow", addresses.invoiceEscrow],
    ["bytecode:credentialRegistry", addresses.credentialRegistry],
  ];

  for (const [label, addr] of entries) {
    if (!addr || !ethers.isAddress(addr)) {
      record(label, false, `invalid/missing address (${String(addr)})`);
      continue;
    }
    try {
      const code = await withTimeout(provider.getCode(addr), 8_000, `getCode timed out for ${label}`);
      const ok = typeof code === "string" && code !== "0x" && code.length > 2;
      record(label, ok, ok ? `${addr} (${(code.length - 2) / 2} bytes)` : `no bytecode at ${addr}`);
    } catch (err: any) {
      record(label, false, `RPC error (${String(err?.message ?? err)})`);
    }
  }

  // 2) SponsorPaymaster.getDeposit() > 0
  try {
    const paymaster = new ethers.Contract(addresses.sponsorPaymaster, PAYMASTER_ABI, provider);
    const deposit: bigint = await withTimeout(paymaster.getDeposit(), 8_000, "getDeposit timed out");
    record(
      "paymaster.getDeposit > 0",
      deposit > 0n,
      `${ethers.formatEther(deposit)} ETH`
    );
  } catch (err: any) {
    record("paymaster.getDeposit > 0", false, `call failed (${String(err?.message ?? err)})`);
  }

  // 3) SettlementVault.vaultBalance() >= 0
  try {
    const vault = new ethers.Contract(addresses.settlementVault, VAULT_ABI, provider);
    const balance: bigint = await withTimeout(vault.vaultBalance(), 8_000, "vaultBalance timed out");
    record(
      "vault.vaultBalance >= 0",
      balance >= 0n,
      `${ethers.formatUnits(balance, 6)} USDC`
    );
  } catch (err: any) {
    record("vault.vaultBalance >= 0", false, `call failed (${String(err?.message ?? err)})`);
  }

  // 4) InvoiceEscrow.hasRole(VAULT_ROLE, vaultAddress) === true & protocolFeeBps <= 500
  try {
    const escrow = new ethers.Contract(addresses.invoiceEscrow, ESCROW_ABI, provider);
    const vaultRole: string = await withTimeout(escrow.VAULT_ROLE(), 8_000, "VAULT_ROLE timed out");
    const hasVaultRole: boolean = await withTimeout(
      escrow.hasRole(vaultRole, addresses.settlementVault),
      8_000,
      "hasRole timed out"
    );
    record(
      "escrow.hasRole(VAULT_ROLE)",
      hasVaultRole === true,
      `vault=${addresses.settlementVault} -> ${hasVaultRole}`
    );

    const feeBps = BigInt(
      await withTimeout(escrow.protocolFeeBps(), 8_000, "protocolFeeBps timed out")
    );
    record(
      "escrow.protocolFeeBps <= 500",
      feeBps <= MAX_FEE_BPS,
      `${feeBps} bps (${(Number(feeBps) / 100).toFixed(2)}%)`
    );
  } catch (err: any) {
    record("escrow invariants", false, `call failed (${String(err?.message ?? err)})`);
  }

  // 5) CredentialRegistry.supportsInterface("0xb45a3c0e") === true
  try {
    const creds = new ethers.Contract(addresses.credentialRegistry, CREDS_ABI, provider);
    const supported: boolean = await withTimeout(
      creds.supportsInterface(ERC5192_INTERFACE_ID),
      8_000,
      "supportsInterface timed out"
    );
    record(
      "creds.ERC5192(0xb45a3c0e)",
      supported === true,
      `supportsInterface=${supported}`
    );
  } catch (err: any) {
    record("creds.ERC5192(0xb45a3c0e)", false, `call failed (${String(err?.message ?? err)})`);
  }

  console.log("Invisible Web3 v2 — Sepolia Post-Deploy Smoke Verification\n");
  printTable(rows);

  const failed = rows.filter((r) => r.status === "FAIL").length;
  console.log(`\nSummary: ${rows.length - failed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Smoke verification error:", err?.message ?? err);
  process.exit(1);
});
