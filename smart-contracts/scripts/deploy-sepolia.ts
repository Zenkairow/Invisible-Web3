import { ethers, network, run } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const DEFAULT_EP_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const CIRCLE_SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

async function main() {
  const [deployer] = await ethers.getSigners();
  if (!deployer) {
    throw new Error("Missing DEPLOYER_PRIVATE_KEY in smart-contracts/.env");
  }

  const net = await ethers.provider.getNetwork();
  console.log(`Deploying Invisible Web3 v2 to ${network.name} (chainId=${net.chainId})`);
  console.log(`Deployer: ${deployer.address}`);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Balance: ${ethers.formatEther(balance)} ETH`);
  if (balance < ethers.parseEther("0.1")) {
    throw new Error("Deployer needs at least 0.1 SepoliaETH for deployment + Paymaster funding");
  }

  const entryPointAddr = process.env.ENTRY_POINT_V07_ADDRESS || DEFAULT_EP_V07;
  const verifyingSigner = process.env.VERIFYING_SIGNER_ADDRESS || deployer.address;
  const settlementOperator = process.env.SETTLEMENT_OPERATOR_ADDRESS || deployer.address;
  const credentialIssuer = process.env.CREDENTIAL_ISSUER_ADDRESS || deployer.address;
  const pauser = process.env.PAUSER_ADDRESS || deployer.address;
  const usdcMode = (process.env.USDC_MODE || "test").toLowerCase();

  let usdcAddr: string;
  if (usdcMode === "circle") {
    usdcAddr = process.env.CIRCLE_SEPOLIA_USDC_ADDRESS || CIRCLE_SEPOLIA_USDC;
    console.log(`Using official Circle Sepolia USDC: ${usdcAddr}`);
  } else {
    const TestUSDC = await ethers.getContractFactory("TestUSDC");
    const testUsdc = await TestUSDC.deploy(deployer.address, true);
    await testUsdc.waitForDeployment();
    usdcAddr = await testUsdc.getAddress();
    console.log(`TestUSDC deployed: ${usdcAddr}`);
  }

  const Factory = await ethers.getContractFactory("InvisibleAccountFactory");
  const factory = await Factory.deploy(entryPointAddr, usdcAddr);
  await factory.waitForDeployment();
  const factoryAddr = await ethers.resolveAddress(factory.target);
  console.log(`InvisibleAccountFactory deployed: ${factoryAddr}`);

  const Paymaster = await ethers.getContractFactory("SponsorPaymaster");
  const paymaster = await Paymaster.deploy(entryPointAddr, verifyingSigner, pauser);
  await paymaster.waitForDeployment();
  const paymasterAddr = await paymaster.getAddress();
  console.log(`SponsorPaymaster deployed: ${paymasterAddr}`);

  // Deposit 0.35 SepoliaETH into EntryPoint for gasless user ops
  const depositTx = await paymaster.deposit({ value: ethers.parseEther("0.35") });
  await depositTx.wait();
  console.log(`SponsorPaymaster funded with 0.35 SepoliaETH on EntryPoint`);

  const dailyOutflowLimit = BigInt(50_000) * 1_000_000n; // 50,000 USDC / 24h circuit breaker
  const Vault = await ethers.getContractFactory("SettlementVault");
  const vault = await Vault.deploy(
    usdcAddr,
    deployer.address,
    settlementOperator,
    pauser,
    dailyOutflowLimit
  );
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  console.log(`SettlementVault deployed: ${vaultAddr}`);

  if (usdcMode !== "circle") {
    const token = await ethers.getContractAt("TestUSDC", usdcAddr);
    const seedAmount = BigInt(1_000_000) * 1_000_000n; // 1,000,000 tUSDC initial pool
    const mintTx = await token.mint(vaultAddr, seedAmount);
    await mintTx.wait();
    console.log(`Seeded SettlementVault with 1,000,000 tUSDC (initial deploy only — never minted in off-ramp)`);
  }

  const Escrow = await ethers.getContractFactory("InvoiceEscrow");
  const escrow = await Escrow.deploy(
    usdcAddr,
    deployer.address,
    settlementOperator,
    pauser,
    vaultAddr,
    100 // 1.00%
  );
  await escrow.waitForDeployment();
  const escrowAddr = await escrow.getAddress();
  const grantTx = await escrow.grantRole(await escrow.VAULT_ROLE(), vaultAddr);
  await grantTx.wait();
  console.log(`InvoiceEscrow deployed & VAULT_ROLE granted: ${escrowAddr}`);

  const Creds = await ethers.getContractFactory("CredentialRegistry");
  const creds = await Creds.deploy(deployer.address, credentialIssuer);
  await creds.waitForDeployment();
  const credsAddr = await creds.getAddress();
  console.log(`CredentialRegistry deployed: ${credsAddr}`);

  const latestBlock = await ethers.provider.getBlockNumber();
  const manifest = {
    network: network.name,
    chainId: Number(net.chainId),
    deployedAt: new Date().toISOString(),
    deployBlock: latestBlock,
    entryPointVersion: "v0.7",
    usdcMode,
    addresses: {
      entryPoint: entryPointAddr,
      usdc: usdcAddr,
      accountFactory: factoryAddr,
      sponsorPaymaster: paymasterAddr,
      settlementVault: vaultAddr,
      invoiceEscrow: escrowAddr,
      credentialRegistry: credsAddr,
    },
    roles: {
      admin: deployer.address,
      verifyingSigner,
      settlementOperator,
      credentialIssuer,
      pauser,
    },
  };

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${network.name}.json`);
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log(`\nSaved deployment manifest to ${outPath}`);

  if (process.env.ETHERSCAN_API_KEY && network.name === "sepolia") {
    console.log("Waiting 30s before Etherscan verification...");
    await new Promise((r) => setTimeout(r, 30_000));
    const verifyTargets: Array<{ address: string; args: unknown[] }> = [
      { address: factoryAddr, args: [entryPointAddr, usdcAddr] },
      { address: paymasterAddr, args: [entryPointAddr, verifyingSigner, pauser] },
      { address: vaultAddr, args: [usdcAddr, deployer.address, settlementOperator, pauser, dailyOutflowLimit] },
      { address: escrowAddr, args: [usdcAddr, deployer.address, settlementOperator, pauser, vaultAddr, 100] },
      { address: credsAddr, args: [deployer.address, credentialIssuer] },
    ];
    if (usdcMode !== "circle") {
      verifyTargets.unshift({ address: usdcAddr, args: [deployer.address, true] });
    }
    for (const t of verifyTargets) {
      try {
        await run("verify:verify", { address: t.address, constructorArguments: t.args });
        console.log(`Verified: ${t.address}`);
      } catch (e: any) {
        console.warn(`Verify skipped/warn for ${t.address}: ${e.message}`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
