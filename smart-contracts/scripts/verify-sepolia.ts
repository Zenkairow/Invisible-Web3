import { run } from "hardhat";
import * as fs from "fs";
import * as path from "path";

interface DeploymentManifest {
  network: string;
  chainId: number;
  usdcMode: string;
  addresses: {
    entryPoint: string;
    usdc: string;
    accountFactory: string;
    sponsorPaymaster: string;
    settlementVault: string;
    invoiceEscrow: string;
    credentialRegistry: string;
  };
  roles: {
    admin: string;
    verifyingSigner: string;
    settlementOperator: string;
    credentialIssuer: string;
    pauser: string;
  };
  config?: {
    dailyOutflowLimit?: string;
    protocolFeeBps?: number;
  };
}

function isAlreadyVerifiedError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("already verified") || lower.includes("contract source code already verified");
}

async function main() {
  if (!process.env.ETHERSCAN_API_KEY) {
    throw new Error("Missing ETHERSCAN_API_KEY in smart-contracts/.env");
  }

  const manifestPath = path.join(__dirname, "..", "deployments", "sepolia.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Missing deployment manifest at ${manifestPath}. Run \`npm run deploy:sepolia\` first.`
    );
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as DeploymentManifest;
  const { addresses, roles, usdcMode } = manifest;

  const dailyOutflowLimit = manifest.config?.dailyOutflowLimit
    ? BigInt(manifest.config.dailyOutflowLimit)
    : BigInt(50_000) * 1_000_000n;
  const protocolFeeBps = manifest.config?.protocolFeeBps ?? 100;

  const targets: Array<{ name: string; address: string; constructorArguments: unknown[] }> = [
    {
      name: "InvisibleAccountFactory",
      address: addresses.accountFactory,
      constructorArguments: [addresses.entryPoint, addresses.usdc],
    },
    {
      name: "SponsorPaymaster",
      address: addresses.sponsorPaymaster,
      constructorArguments: [addresses.entryPoint, roles.verifyingSigner, roles.pauser],
    },
    {
      name: "SettlementVault",
      address: addresses.settlementVault,
      constructorArguments: [
        addresses.usdc,
        roles.admin,
        roles.settlementOperator,
        roles.pauser,
        dailyOutflowLimit,
      ],
    },
    {
      name: "InvoiceEscrow",
      address: addresses.invoiceEscrow,
      constructorArguments: [
        addresses.usdc,
        roles.admin,
        roles.settlementOperator,
        roles.pauser,
        addresses.settlementVault,
        protocolFeeBps,
      ],
    },
    {
      name: "CredentialRegistry",
      address: addresses.credentialRegistry,
      constructorArguments: [roles.admin, roles.credentialIssuer],
    },
  ];

  if (usdcMode !== "circle") {
    targets.unshift({
      name: "TestUSDC",
      address: addresses.usdc,
      constructorArguments: [roles.admin, true],
    });
  }

  let verifiedCount = 0;
  let failedCount = 0;

  console.log(`Verifying ${targets.length} contracts on Sepolia Etherscan (chainId=${manifest.chainId})...`);

  for (const target of targets) {
    try {
      await run("verify:verify", {
        address: target.address,
        constructorArguments: target.constructorArguments,
      });
      verifiedCount++;
      console.log(`[OK] ${target.name} verified at ${target.address}`);
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (isAlreadyVerifiedError(msg)) {
        verifiedCount++;
        console.log(`[OK] ${target.name} already verified at ${target.address}`);
      } else {
        failedCount++;
        console.error(`[FAIL] ${target.name} (${target.address}): ${msg}`);
      }
    }
  }

  console.log(`\nVerification complete: ${verifiedCount} verified, ${failedCount} failed.`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
