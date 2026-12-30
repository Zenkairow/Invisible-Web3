import * as fs from "fs";
import * as path from "path";

const SEPOLIA_CHAIN_ID = 11155111;

interface DeploymentManifest {
  network?: string;
  chainId?: number;
  deployedAt?: string | null;
  deployBlock?: number | null;
  entryPointVersion?: string;
  usdcMode?: string | null;
  addresses?: Partial<Record<AddressKey, string | null>>;
}

type AddressKey =
  | "entryPoint"
  | "usdc"
  | "accountFactory"
  | "sponsorPaymaster"
  | "settlementVault"
  | "invoiceEscrow"
  | "credentialRegistry";

const ADDRESS_KEYS: AddressKey[] = [
  "entryPoint",
  "usdc",
  "accountFactory",
  "sponsorPaymaster",
  "settlementVault",
  "invoiceEscrow",
  "credentialRegistry",
];

const ARTIFACT_SOURCES: Record<string, string> = {
  EntryPoint: "@account-abstraction/contracts/core/EntryPoint.sol/EntryPoint.json",
  InvisibleAccount: "contracts/aa/InvisibleAccount.sol/InvisibleAccount.json",
  InvisibleAccountFactory: "contracts/aa/InvisibleAccountFactory.sol/InvisibleAccountFactory.json",
  SponsorPaymaster: "contracts/aa/SponsorPaymaster.sol/SponsorPaymaster.json",
  SettlementVault: "contracts/core/SettlementVault.sol/SettlementVault.json",
  InvoiceEscrow: "contracts/core/InvoiceEscrow.sol/InvoiceEscrow.json",
  CredentialRegistry: "contracts/core/CredentialRegistry.sol/CredentialRegistry.json",
  TestUSDC: "contracts/tokens/TestUSDC.sol/TestUSDC.json",
};

function readAbi(artifactsDir: string, relativeArtifactPath: string): unknown[] {
  const fullPath = path.join(artifactsDir, relativeArtifactPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(
      `Missing compiled artifact: ${fullPath}. Run \`npx hardhat compile\` first.`
    );
  }
  const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  if (!Array.isArray(parsed.abi)) {
    throw new Error(`Invalid ABI array in artifact: ${fullPath}`);
  }
  // Strictly export public ABI only — never bytecode, deployedBytecode, or metadata.
  return parsed.abi;
}

function main() {
  const rootDir = path.resolve(__dirname, "..");
  const artifactsDir = path.join(rootDir, "artifacts");
  const deploymentPath = path.join(rootDir, "deployments", "sepolia.json");

  let manifest: DeploymentManifest = {};
  const hasDeployment = fs.existsSync(deploymentPath);
  if (hasDeployment) {
    manifest = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
  }

  const addresses: Record<AddressKey, string | null> = {
    entryPoint: null,
    usdc: null,
    accountFactory: null,
    sponsorPaymaster: null,
    settlementVault: null,
    invoiceEscrow: null,
    credentialRegistry: null,
  };

  for (const key of ADDRESS_KEYS) {
    const val = manifest.addresses?.[key];
    addresses[key] = typeof val === "string" && val.length > 0 ? val : null;
  }

  const deployed =
    hasDeployment && ADDRESS_KEYS.every((k) => typeof addresses[k] === "string" && addresses[k] !== null);

  const abis: Record<string, unknown[]> = {};
  for (const [name, relPath] of Object.entries(ARTIFACT_SOURCES)) {
    abis[name] = readAbi(artifactsDir, relPath);
  }

  const payload = {
    network: manifest.network ?? "sepolia",
    chainId: manifest.chainId ?? SEPOLIA_CHAIN_ID,
    entryPointVersion: manifest.entryPointVersion ?? "v0.7",
    deployed,
    deployedAt: manifest.deployedAt ?? null,
    deployBlock: manifest.deployBlock ?? null,
    usdcMode: manifest.usdcMode ?? null,
    addresses,
    abis,
  };

  const outputs = [
    path.resolve(rootDir, "..", "backend", "src", "modules", "aa", "generated-abis.json"),
    path.resolve(rootDir, "..", "frontend", "src", "lib", "contracts.json"),
  ];

  const serialized = JSON.stringify(payload, null, 2) + "\n";
  for (const outPath of outputs) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized, "utf8");
    console.log(`Exported public ABIs & addresses -> ${outPath} (${serialized.length} bytes)`);
  }

  console.log(
    `Export summary: chainId=${payload.chainId}, contracts=${Object.keys(abis).length}, deployed=${deployed}`
  );
}

main();
