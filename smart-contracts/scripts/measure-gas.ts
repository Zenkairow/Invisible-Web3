import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const USDC = (n: number) => BigInt(n) * 1_000_000n;

function packTwoUint128(high: bigint, low: bigint): string {
  return ethers.solidityPacked(["uint128", "uint128"], [high, low]);
}

interface GasRow {
  operation: string;
  gasUsed: string;
  notes: string;
}

async function main() {
  const [admin, verifyingSigner, operator, issuer, pauser, aliceOwner, bob, aiAgent] =
    await ethers.getSigners();

  const EntryPoint = await ethers.getContractFactory("EntryPoint");
  const entryPoint = await EntryPoint.deploy();
  const TestUSDC = await ethers.getContractFactory("TestUSDC");
  const usdc = await TestUSDC.deploy(admin.address, true);
  const Factory = await ethers.getContractFactory("InvisibleAccountFactory");
  const factory = await Factory.deploy(await entryPoint.getAddress(), await usdc.getAddress());
  const Paymaster = await ethers.getContractFactory("SponsorPaymaster");
  const paymaster = await Paymaster.deploy(
    await entryPoint.getAddress(),
    verifyingSigner.address,
    pauser.address
  );
  await paymaster.deposit({ value: ethers.parseEther("2.0") });

  const Vault = await ethers.getContractFactory("SettlementVault");
  const vault = await Vault.deploy(
    await usdc.getAddress(),
    admin.address,
    operator.address,
    pauser.address,
    USDC(50_000)
  );
  await usdc.mint(await vault.getAddress(), USDC(1_000_000));

  const Escrow = await ethers.getContractFactory("InvoiceEscrow");
  const escrow = await Escrow.deploy(
    await usdc.getAddress(),
    admin.address,
    operator.address,
    pauser.address,
    await vault.getAddress(),
    100
  );
  await escrow.grantRole(await escrow.VAULT_ROLE(), await vault.getAddress());

  const Creds = await ethers.getContractFactory("CredentialRegistry");
  const creds = await Creds.deploy(admin.address, issuer.address);

  const rows: GasRow[] = [];
  const record = (operation: string, gasUsed: bigint, notes: string) => {
    rows.push({ operation, gasUsed: gasUsed.toString(), notes });
  };

  // 1) InvisibleAccountFactory.createAccount
  const salt = ethers.id("gas-bench-alice");
  const accountAddr = await factory.predictAddress(aliceOwner.address, salt);
  const createRcpt = await (await factory.createAccount(aliceOwner.address, salt)).wait();
  record("InvisibleAccountFactory.createAccount", createRcpt!.gasUsed, "ERC1967Proxy CREATE2 deploy");

  const account = await ethers.getContractAt("InvisibleAccount", accountAddr);

  // 2) SettlementVault.dispenseDeposit
  const dispRcpt = await (
    await vault
      .connect(operator)
      .dispenseDeposit(ethers.id("gas_dep_1"), accountAddr, USDC(200), USDC(1))
  ).wait();
  record("SettlementVault.dispenseDeposit", dispRcpt!.gasUsed, "200 USDC net + 1 USDC fee");

  // 3) Sponsored UserOperation (handleOps transfer + SponsorPaymaster overhead)
  const usdcAddr = await usdc.getAddress();
  const transferSel = usdc.interface.getFunction("transfer")!.selector;
  const now = await time.latest();
  await account
    .connect(aliceOwner)
    .setSessionKey(aiAgent.address, now + 3600, USDC(50), USDC(100), usdcAddr, transferSel);

  const callData = account.interface.encodeFunctionData("execute", [
    usdcAddr,
    0,
    usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(20)]),
  ]);
  const nonce = await entryPoint.getNonce(accountAddr, 0);
  const validUntil = now + 300;
  const validAfter = now - 5;
  const maxCostWei = ethers.parseEther("0.05");
  const gasTier = 1;
  const intentIdHash = ethers.id("gas_userop_1");
  const baseUserOp = {
    sender: accountAddr,
    nonce,
    initCode: "0x",
    callData,
    accountGasLimits: packTwoUint128(300_000n, 300_000n),
    preVerificationGas: 60_000n,
    gasFees: packTwoUint128(ethers.parseUnits("2", "gwei"), ethers.parseUnits("20", "gwei")),
    paymasterAndData: "0x",
    signature: "0x",
  };
  const pmHash = await paymaster.getHash(
    baseUserOp,
    validUntil,
    validAfter,
    maxCostWei,
    gasTier,
    intentIdHash
  );
  const pmSig = await verifyingSigner.signMessage(ethers.getBytes(pmHash));
  const pmConfig = ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint48", "uint48", "uint128", "uint8", "bytes32"],
    [validUntil, validAfter, maxCostWei, gasTier, intentIdHash]
  );
  const opWithPm = {
    ...baseUserOp,
    paymasterAndData: ethers.solidityPacked(
      ["address", "uint128", "uint128", "bytes", "bytes"],
      [await paymaster.getAddress(), 200_000n, 100_000n, pmConfig, pmSig]
    ),
  };
  const userOpHash = await entryPoint.getUserOpHash(opWithPm);
  const sig = await aiAgent.signMessage(ethers.getBytes(userOpHash));
  const handleRcpt = await (
    await entryPoint.handleOps([{ ...opWithPm, signature: sig }], operator.address)
  ).wait();

  let actualUserOpGas = 0n;
  for (const log of handleRcpt!.logs) {
    try {
      const parsed = entryPoint.interface.parseLog(log);
      if (parsed?.name === "UserOperationEvent") {
        actualUserOpGas = BigInt(parsed.args.actualGasUsed);
      }
    } catch {
      // ignore non-EP logs
    }
  }
  record(
    "EntryPoint.handleOps (sponsored ERC-20 transfer)",
    handleRcpt!.gasUsed,
    `tx receipt gas (UserOp actualGasUsed=${actualUserOpGas})`
  );

  // 4) SettlementVault.receiveWithdrawal + refundWithdrawal
  await vault
    .connect(operator)
    .dispenseDeposit(ethers.id("gas_dep_alice"), aliceOwner.address, USDC(100), 0);
  await usdc.connect(aliceOwner).approve(await vault.getAddress(), USDC(40));
  const wdIntent = ethers.id("gas_wd_1");
  const recvRcpt = await (
    await vault.receiveWithdrawal(wdIntent, aliceOwner.address, USDC(40))
  ).wait();
  record("SettlementVault.receiveWithdrawal", recvRcpt!.gasUsed, "40 USDC pull + intake record");

  const refRcpt = await (
    await vault.connect(operator).refundWithdrawal(wdIntent, aliceOwner.address, USDC(40))
  ).wait();
  record("SettlementVault.refundWithdrawal", refRcpt!.gasUsed, "40 USDC compensating refund");

  // 5) InvoiceEscrow.fundInvoiceFromVault (via vault.fundEscrowOnBehalf), releaseInvoice, claim
  const invId = ethers.id("INV-GAS-001");
  const fundRcpt = await (
    await vault
      .connect(operator)
      .fundEscrowOnBehalf(
        ethers.id("gas_inv_intent"),
        await escrow.getAddress(),
        invId,
        aliceOwner.address,
        bob.address,
        USDC(1_000),
        now + 3600
      )
  ).wait();
  record(
    "InvoiceEscrow.fundInvoiceFromVault (via vault)",
    fundRcpt!.gasUsed,
    "includes vault quota + approve + escrow create"
  );

  await time.increase(3601);
  const relRcpt = await (await escrow.connect(aliceOwner).releaseInvoice(invId)).wait();
  record("InvoiceEscrow.releaseInvoice", relRcpt!.gasUsed, "auto-release post-deadline (pull credit)");

  const claimRcpt = await (await escrow.connect(aliceOwner).claim()).wait();
  record("InvoiceEscrow.claim", claimRcpt!.gasUsed, "pull-payment ERC-20 payout (990 USDC)");

  // 6) CredentialRegistry.mintWithPermit
  const network = await ethers.provider.getNetwork();
  const domain = {
    name: "InvisibleWeb3CredentialRegistry",
    version: "2",
    chainId: network.chainId,
    verifyingContract: await creds.getAddress(),
  };
  const types = {
    MintCredential: [
      { name: "to", type: "address" },
      { name: "credentialType", type: "bytes32" },
      { name: "metadataURI", type: "string" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const deadline = (await time.latest()) + 3600;
  const credType = ethers.id("VERIFIED_FREELANCER");
  const uri = "ipfs://iw3/cred/gas-bench.json";
  const credSig = await issuer.signTypedData(domain, types, {
    to: aliceOwner.address,
    credentialType: credType,
    metadataURI: uri,
    nonce: 1,
    deadline,
  });
  const mintRcpt = await (
    await creds.mintWithPermit(aliceOwner.address, credType, uri, 1, deadline, credSig)
  ).wait();
  record("CredentialRegistry.mintWithPermit", mintRcpt!.gasUsed, "ERC-5192 soulbound + EIP-712");

  console.log("### Measured Local Hardhat Gas Usage (Cancun, solc 0.8.24, viaIR, runs=200)\n");
  console.log("| Operation | Gas Used | Notes |");
  console.log("| --- | ---: | --- |");
  for (const r of rows) {
    console.log(`| \`${r.operation}\` | ${Number(r.gasUsed).toLocaleString("en-US")} | ${r.notes} |`);
  }
  console.log("\nJSON:");
  console.log(JSON.stringify(rows, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
