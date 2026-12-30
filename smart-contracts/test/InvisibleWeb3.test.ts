import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const USDC = (n: number) => BigInt(n) * 1_000_000n;

function packTwoUint128(high: bigint, low: bigint): string {
  return ethers.solidityPacked(["uint128", "uint128"], [high, low]);
}

describe("Invisible Web3 v2 — Smart Contract Suite (ERC-4337 v0.7)", () => {
  async function deployFixture() {
    const [admin, verifyingSigner, operator, issuer, pauser, aliceOwner, bob, aiAgent, attacker] =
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
      100 // 1.00%
    );
    await escrow.grantRole(await escrow.VAULT_ROLE(), await vault.getAddress());

    const Creds = await ethers.getContractFactory("CredentialRegistry");
    const creds = await Creds.deploy(admin.address, issuer.address);

    return {
      admin,
      verifyingSigner,
      operator,
      issuer,
      pauser,
      aliceOwner,
      bob,
      aiAgent,
      attacker,
      entryPoint,
      usdc,
      factory,
      paymaster,
      vault,
      escrow,
      creds,
    };
  }

  describe("InvisibleAccountFactory & Session Keys", () => {
    it("deploys deterministically via CREATE2 matching counterfactual getAddress", async () => {
      const { factory, aliceOwner } = await deployFixture();
      const salt = ethers.id("alice@invisibleweb3.app");
      const predicted = await factory.predictAddress(aliceOwner.address, salt);
      await factory.createAccount(aliceOwner.address, salt);
      const code = await ethers.provider.getCode(predicted);
      expect(code).to.not.equal("0x");
      // Calling createAccount again is idempotent
      await factory.createAccount(aliceOwner.address, salt);
      expect(await factory.predictAddress(aliceOwner.address, salt)).to.equal(predicted);
    });

    it("enforces ERC-20 per-tx AND daily rolling caps on-chain for AI session keys (single & batch)", async () => {
      const {
        entryPoint,
        usdc,
        factory,
        paymaster,
        vault,
        verifyingSigner,
        operator,
        aliceOwner,
        bob,
        aiAgent,
      } = await deployFixture();

      const salt = ethers.id("alice-agent-wallet");
      const accountAddr = await factory.predictAddress(aliceOwner.address, salt);
      await factory.createAccount(aliceOwner.address, salt);
      const account = await ethers.getContractAt("InvisibleAccount", accountAddr);

      // Fund Alice smart wallet with 200 USDC via vault dispensation
      const depositIntent = ethers.id("intent_dep_1");
      await vault.connect(operator).dispenseDeposit(depositIntent, accountAddr, USDC(200), USDC(0));

      const now = await time.latest();
      const usdcAddr = await usdc.getAddress();
      const transferSelector = usdc.interface.getFunction("transfer")!.selector;

      // Configure session key: max 25 USDC per tx, max 40 USDC per 24h
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      async function buildAndSendAgentOp(callData: string, intentId: string, validUntilOffset = 300) {
        const nonce = await entryPoint.getNonce(accountAddr, 0);
        const latest = await time.latest();
        const validUntil = latest + validUntilOffset;
        const validAfter = latest - 5;
        const maxCostWei = ethers.parseEther("0.05");
        const gasTier = 1;
        const intentIdHash = ethers.id(intentId);

        const accountGasLimits = packTwoUint128(300_000n, 300_000n);
        const gasFees = packTwoUint128(ethers.parseUnits("2", "gwei"), ethers.parseUnits("20", "gwei"));
        const preVerificationGas = 60_000n;

        const baseUserOp = {
          sender: accountAddr,
          nonce,
          initCode: "0x",
          callData,
          accountGasLimits,
          preVerificationGas,
          gasFees,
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
        const paymasterAndData = ethers.solidityPacked(
          ["address", "uint128", "uint128", "bytes", "bytes"],
          [await paymaster.getAddress(), 200_000n, 100_000n, pmConfig, pmSig]
        );

        const opWithPm = { ...baseUserOp, paymasterAndData };
        const userOpHash = await entryPoint.getUserOpHash(opWithPm);
        const signature = await aiAgent.signMessage(ethers.getBytes(userOpHash));
        return entryPoint.handleOps([{ ...opWithPm, signature }], operator.address);
      }

      // 1) Allowed micro-payment: 20 USDC succeeds gaslessly!
      const transfer20 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(20)]);
      const exec20 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer20]);
      await expect(buildAndSendAgentOp(exec20, "agent_tx_1")).to.emit(paymaster, "UserOpSponsored");
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(20));

      // 2) Over per-tx limit: 30 USDC (> 25 USDC cap) reverts on-chain (UserOp reverts cleanly)
      const transfer30 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(30)]);
      const exec30 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer30]);
      await buildAndSendAgentOp(exec30, "agent_tx_over_pertx");
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(20)); // Unchanged!

      // 3) Batch bypass attempt: 2 x 15 USDC = 30 USDC (20 + 30 = 50 > 40 dailyCap) reverts atomically!
      const transfer15 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(15)]);
      const execBatch = account.interface.encodeFunctionData("executeBatch", [
        [usdcAddr, usdcAddr],
        [0, 0],
        [transfer15, transfer15],
      ]);
      await buildAndSendAgentOp(execBatch, "agent_tx_batch_bypass");
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(20)); // Unchanged!
    });
  });

  describe("SettlementVault (Solvency, Replay Protection & Outflow Circuit Breaker)", () => {
    it("prevents replay, enforces daily outflow limit, and proves refundWithdrawal solvency", async () => {
      const { usdc, vault, operator, aliceOwner, attacker } = await deployFixture();
      const intentId = ethers.id("dep_unique_1");

      // Dispense works once
      await vault.connect(operator).dispenseDeposit(intentId, aliceOwner.address, USDC(100), USDC(1));
      expect(await usdc.balanceOf(aliceOwner.address)).to.equal(USDC(100));

      // Replay reverts
      await expect(
        vault.connect(operator).dispenseDeposit(intentId, aliceOwner.address, USDC(100), USDC(1))
      ).to.be.revertedWithCustomError(vault, "IntentAlreadyProcessed");

      // Exceeding 50,000 USDC daily outflow cap reverts
      await expect(
        vault
          .connect(operator)
          .dispenseDeposit(ethers.id("dep_huge"), aliceOwner.address, USDC(50_000), 0)
      ).to.be.revertedWithCustomError(vault, "DailyOutflowLimitExceeded");

      // Forged refund without recorded withdrawal reverts!
      const wdIntent = ethers.id("wd_1");
      await expect(
        vault.connect(operator).refundWithdrawal(wdIntent, attacker.address, USDC(100))
      ).to.be.revertedWithCustomError(vault, "WithdrawalNotRecorded");

      // Real withdrawal receive -> compensating refund succeeds exactly once
      await usdc.connect(aliceOwner).approve(await vault.getAddress(), USDC(40));
      await vault.receiveWithdrawal(wdIntent, aliceOwner.address, USDC(40));
      expect(await usdc.balanceOf(aliceOwner.address)).to.equal(USDC(60));

      await vault.connect(operator).refundWithdrawal(wdIntent, aliceOwner.address, USDC(40));
      expect(await usdc.balanceOf(aliceOwner.address)).to.equal(USDC(100));

      await expect(
        vault.connect(operator).refundWithdrawal(wdIntent, aliceOwner.address, USDC(40))
      ).to.be.revertedWithCustomError(vault, "WithdrawalAlreadyRefunded");
    });

    it("enforces pauser circuit breaker immediately", async () => {
      const { vault, pauser, operator, aliceOwner } = await deployFixture();
      await vault.connect(pauser).pause();
      await expect(
        vault
          .connect(operator)
          .dispenseDeposit(ethers.id("while_paused"), aliceOwner.address, USDC(10), 0)
      ).to.be.revertedWithCustomError(vault, "EnforcedPause");
    });
  });

  describe("InvoiceEscrow (Dual-Rail, Auto-Release, Dispute & Reentrancy Safety)", () => {
    it("funds from vault, enforces 1% fee, auto-releases after deadline, and uses pull claim", async () => {
      const { usdc, vault, escrow, operator, aliceOwner, bob } = await deployFixture();
      const invId = ethers.id("INV-2026-001");
      const autoReleaseAt = (await time.latest()) + 3600;

      await vault
        .connect(operator)
        .fundEscrowOnBehalf(
          ethers.id("intent_inv_1"),
          await escrow.getAddress(),
          invId,
          aliceOwner.address,
          bob.address,
          USDC(1_000),
          autoReleaseAt
        );

      // Early auto-release blocked for random caller
      await expect(escrow.connect(aliceOwner).releaseInvoice(invId)).to.be.revertedWithCustomError(
        escrow,
        "AutoReleaseNotReached"
      );

      // Advance past deadline -> permissionless release works!
      await time.increase(3601);
      await escrow.connect(aliceOwner).releaseInvoice(invId);

      expect(await escrow.claimableBalance(aliceOwner.address)).to.equal(USDC(990));
      expect(await escrow.claimableBalance(await vault.getAddress())).to.equal(USDC(10));

      await escrow.connect(aliceOwner).claim();
      expect(await usdc.balanceOf(aliceOwner.address)).to.equal(USDC(990));
    });

    it("blocks malicious ERC-20 reentrancy on pull claim()", async () => {
      const { admin, operator, pauser, aliceOwner, bob } = await deployFixture();
      const Evil = await ethers.getContractFactory("ReentrantToken");
      const evil = await Evil.deploy();
      const Escrow = await ethers.getContractFactory("InvoiceEscrow");
      const evilEscrow = await Escrow.deploy(
        await evil.getAddress(),
        admin.address,
        operator.address,
        pauser.address,
        admin.address,
        0
      );
      await evil.mint(bob.address, USDC(100));
      await evil.connect(bob).approve(await evilEscrow.getAddress(), USDC(100));
      const invId = ethers.id("INV-EVIL");
      await evilEscrow.connect(bob).fundInvoice(invId, aliceOwner.address, USDC(100), 0);
      await evilEscrow.connect(bob).releaseInvoice(invId);

      await evil.armAttack(await evilEscrow.getAddress());
      await evilEscrow.connect(aliceOwner).claim();
      expect(await evil.reenterAttempts()).to.equal(1n);
      expect(await evil.balanceOf(aliceOwner.address)).to.equal(USDC(100));
    });
  });

  describe("CredentialRegistry (ERC-5192 Soulbound + EIP-712 Replay Defense)", () => {
    it("mints with EIP-712 signature, blocks replay & transfers, supports revocation", async () => {
      const { creds, issuer, aliceOwner, bob } = await deployFixture();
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
      const credType = ethers.id("VERIFIED_FREELANCER");
      const uri = "ipfs://iw3/cred/1.json";
      const deadline = (await time.latest()) + 3600;
      const value = { to: aliceOwner.address, credentialType: credType, metadataURI: uri, nonce: 1, deadline };
      const sig = await issuer.signTypedData(domain, types, value);

      await creds.mintWithPermit(aliceOwner.address, credType, uri, 1, deadline, sig);
      expect(await creds.ownerOf(1)).to.equal(aliceOwner.address);
      expect(await creds.locked(1)).to.equal(true);
      expect(await creds.isValid(1)).to.equal(true);

      // Replay blocked
      await expect(
        creds.mintWithPermit(aliceOwner.address, credType, uri, 1, deadline, sig)
      ).to.be.revertedWithCustomError(creds, "NonceAlreadyUsed");

      // Soulbound transfer blocked
      await expect(
        creds.connect(aliceOwner).transferFrom(aliceOwner.address, bob.address, 1)
      ).to.be.revertedWithCustomError(creds, "SoulboundNonTransferable");

      // Revocation flips isValid -> false
      await creds.connect(issuer).revoke(1, ethers.id("POLICY_VIOLATION"));
      expect(await creds.isValid(1)).to.equal(false);
    });
  });
});
