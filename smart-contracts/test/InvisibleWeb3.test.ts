import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import type { Interface } from "ethers";

const USDC = (n: number) => BigInt(n) * 1_000_000n;

function packTwoUint128(high: bigint, low: bigint): string {
  return ethers.solidityPacked(["uint128", "uint128"], [high, low]);
}

function extractRevertData(err: any): string | null {
  return err?.data ?? err?.error?.data ?? err?.info?.error?.data ?? null;
}

async function expectFailedOpWithInnerError(
  txPromise: Promise<any>,
  entryPoint: { interface: Interface },
  targetContract: { interface: Interface },
  expectedErrorName: string
) {
  let caught: any;
  try {
    await txPromise;
  } catch (err) {
    caught = err;
  }
  expect(caught, `Expected transaction to revert with ${expectedErrorName}`).to.not.be.undefined;

  const msg = String(caught?.message ?? "");
  const data = extractRevertData(caught);
  if (data && typeof data === "string" && data.startsWith("0x") && data.length >= 10) {
    const parsed = entryPoint.interface.parseError(data);
    if (parsed?.name === "FailedOpWithRevert") {
      expect(parsed.args.reason).to.equal("AA33 reverted");
      const inner = targetContract.interface.parseError(parsed.args.inner);
      expect(inner?.name).to.equal(expectedErrorName);
      return;
    }
  }
  expect(msg).to.include("AA33 reverted");
}

function parseUserOpOutcome(receipt: any, entryPointIface: Interface, revertIface: Interface) {
  let success: boolean | undefined;
  let revertErrorName: string | undefined;

  for (const log of receipt.logs) {
    try {
      const parsed = entryPointIface.parseLog(log);
      if (parsed?.name === "UserOperationEvent") {
        success = Boolean(parsed.args.success);
      } else if (parsed?.name === "UserOperationRevertReason") {
        const inner = revertIface.parseError(parsed.args.revertReason);
        revertErrorName = inner?.name;
      }
    } catch {
      // Ignore logs from other contracts
    }
  }
  return { success, revertErrorName };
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

  async function deployFundedAccountFixture() {
    const ctx = await deployFixture();
    const {
      entryPoint,
      usdc,
      factory,
      paymaster,
      vault,
      verifyingSigner,
      operator,
      aliceOwner,
      aiAgent,
    } = ctx;

    const salt = ethers.id("alice-agent-wallet");
    const accountAddr = await factory.predictAddress(aliceOwner.address, salt);
    await factory.createAccount(aliceOwner.address, salt);
    const account = await ethers.getContractAt("InvisibleAccount", accountAddr);

    // Fund Alice smart wallet with 200 USDC via vault dispensation
    const depositIntent = ethers.id("intent_dep_1");
    await vault.connect(operator).dispenseDeposit(depositIntent, accountAddr, USDC(200), USDC(0));

    const usdcAddr = await usdc.getAddress();
    const transferSelector = usdc.interface.getFunction("transfer")!.selector;

    async function buildSponsoredUserOp(opts: {
      callData: string;
      intentId?: string;
      signedIntentIdHash?: string;
      paymasterIntentIdHash?: string;
      validUntil?: number;
      validAfter?: number;
      maxCostWei?: bigint;
      gasTier?: number;
      signer?: typeof aiAgent;
      pmSigner?: typeof verifyingSigner;
      verificationGasLimit?: bigint;
      callGasLimit?: bigint;
      preVerificationGas?: bigint;
      maxPriorityFeePerGas?: bigint;
      maxFeePerGas?: bigint;
    }) {
      const nonce = await entryPoint.getNonce(accountAddr, 0);
      const latest = await time.latest();
      const validUntil = opts.validUntil ?? latest + 300;
      const validAfter = opts.validAfter ?? latest - 5;
      const maxCostWei = opts.maxCostWei ?? ethers.parseEther("0.05");
      const gasTier = opts.gasTier ?? 1;
      const baseHash = ethers.id(opts.intentId ?? `intent_${latest}_${nonce}`);
      const signedHash = opts.signedIntentIdHash ?? baseHash;
      const packedHash = opts.paymasterIntentIdHash ?? baseHash;

      const accountGasLimits = packTwoUint128(
        opts.verificationGasLimit ?? 300_000n,
        opts.callGasLimit ?? 300_000n
      );
      const gasFees = packTwoUint128(
        opts.maxPriorityFeePerGas ?? ethers.parseUnits("2", "gwei"),
        opts.maxFeePerGas ?? ethers.parseUnits("20", "gwei")
      );
      const preVerificationGas = opts.preVerificationGas ?? 60_000n;

      const baseUserOp = {
        sender: accountAddr,
        nonce,
        initCode: "0x",
        callData: opts.callData,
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
        signedHash
      );
      const pmSig = await (opts.pmSigner ?? verifyingSigner).signMessage(ethers.getBytes(pmHash));
      const pmConfig = ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint48", "uint48", "uint128", "uint8", "bytes32"],
        [validUntil, validAfter, maxCostWei, gasTier, packedHash]
      );
      const paymasterAndData = ethers.solidityPacked(
        ["address", "uint128", "uint128", "bytes", "bytes"],
        [await paymaster.getAddress(), 200_000n, 100_000n, pmConfig, pmSig]
      );

      const opWithPm = { ...baseUserOp, paymasterAndData };
      const userOpHash = await entryPoint.getUserOpHash(opWithPm);
      const signature = await (opts.signer ?? aiAgent).signMessage(ethers.getBytes(userOpHash));
      return { ...opWithPm, signature };
    }

    async function sendSponsoredUserOp(opts: Parameters<typeof buildSponsoredUserOp>[0]) {
      const userOp = await buildSponsoredUserOp(opts);
      return entryPoint.handleOps([userOp], operator.address);
    }

    return {
      ...ctx,
      accountAddr,
      account,
      usdcAddr,
      transferSelector,
      buildSponsoredUserOp,
      sendSponsoredUserOp,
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
        usdc,
        paymaster,
        aliceOwner,
        bob,
        aiAgent,
        account,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      const now = await time.latest();

      // Configure session key: max 25 USDC per tx, max 40 USDC per 24h
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      // 1) Allowed micro-payment: 20 USDC succeeds gaslessly!
      const transfer20 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(20)]);
      const exec20 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer20]);
      await expect(sendSponsoredUserOp({ callData: exec20, intentId: "agent_tx_1" })).to.emit(
        paymaster,
        "UserOpSponsored"
      );
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(20));

      // 2) Over per-tx limit: 30 USDC (> 25 USDC cap) reverts on-chain (UserOp reverts cleanly)
      const transfer30 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(30)]);
      const exec30 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer30]);
      await sendSponsoredUserOp({ callData: exec30, intentId: "agent_tx_over_pertx" });
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(20)); // Unchanged!

      // 3) Batch bypass attempt: 2 x 15 USDC = 30 USDC (20 + 30 = 50 > 40 dailyCap) reverts atomically!
      const transfer15 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(15)]);
      const execBatch = account.interface.encodeFunctionData("executeBatch", [
        [usdcAddr, usdcAddr],
        [0, 0],
        [transfer15, transfer15],
      ]);
      await sendSponsoredUserOp({ callData: execBatch, intentId: "agent_tx_batch_bypass" });
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(20)); // Unchanged!
    });

    it("rejects an expired session key at EntryPoint validation (AA22)", async () => {
      const { usdc, entryPoint, aliceOwner, bob, aiAgent, account, usdcAddr, transferSelector, sendSponsoredUserOp } =
        await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 60, USDC(25), USDC(40), usdcAddr, transferSelector);

      await time.increase(61);

      const transfer5 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]);
      const exec5 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer5]);
      await expect(
        sendSponsoredUserOp({ callData: exec5, intentId: "expired_sk" })
      ).to.be.revertedWithCustomError(entryPoint, "FailedOp").withArgs(0, "AA22 expired or not due");
      expect(await usdc.balanceOf(bob.address)).to.equal(0n);
    });

    it("rejects a revoked session key at EntryPoint validation (AA24)", async () => {
      const { usdc, entryPoint, aliceOwner, bob, aiAgent, account, usdcAddr, transferSelector, sendSponsoredUserOp } =
        await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);
      await expect(account.connect(aliceOwner).revokeSessionKey(aiAgent.address))
        .to.emit(account, "SessionKeyRevoked")
        .withArgs(aiAgent.address);

      const transfer5 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]);
      const exec5 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer5]);
      await expect(
        sendSponsoredUserOp({ callData: exec5, intentId: "revoked_sk" })
      ).to.be.revertedWithCustomError(entryPoint, "FailedOp").withArgs(0, "AA24 signature error");
      expect(await usdc.balanceOf(bob.address)).to.equal(0n);
    });

    it("blocks session key calls to a disallowed target contract", async () => {
      const {
        admin,
        entryPoint,
        usdc,
        aliceOwner,
        bob,
        aiAgent,
        account,
        accountAddr,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      const OtherToken = await ethers.getContractFactory("TestUSDC");
      const otherToken = await OtherToken.deploy(admin.address, true);
      await otherToken.mint(accountAddr, USDC(50));

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const badCall = otherToken.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]);
      const execBad = account.interface.encodeFunctionData("execute", [await otherToken.getAddress(), 0, badCall]);
      const tx = await sendSponsoredUserOp({ callData: execBad, intentId: "wrong_target" });
      const receipt = await tx.wait();
      const outcome = parseUserOpOutcome(receipt, entryPoint.interface, account.interface);

      expect(outcome.success).to.equal(false);
      expect(outcome.revertErrorName).to.equal("SessionTargetNotAllowed");
      expect(await otherToken.balanceOf(bob.address)).to.equal(0n);
    });

    it("blocks session key calls using a disallowed function selector", async () => {
      const {
        entryPoint,
        usdc,
        aliceOwner,
        bob,
        aiAgent,
        account,
        accountAddr,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const approveCall = usdc.interface.encodeFunctionData("approve", [bob.address, USDC(5)]);
      const execApprove = account.interface.encodeFunctionData("execute", [usdcAddr, 0, approveCall]);
      const tx = await sendSponsoredUserOp({ callData: execApprove, intentId: "wrong_selector" });
      const receipt = await tx.wait();
      const outcome = parseUserOpOutcome(receipt, entryPoint.interface, account.interface);

      expect(outcome.success).to.equal(false);
      expect(outcome.revertErrorName).to.equal("SessionSelectorNotAllowed");
      expect(await usdc.allowance(accountAddr, bob.address)).to.equal(0n);
    });

    it("blocks native ETH transfers initiated by a session key", async () => {
      const {
        entryPoint,
        aliceOwner,
        bob,
        aiAgent,
        account,
        accountAddr,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      await aliceOwner.sendTransaction({ to: accountAddr, value: ethers.parseEther("0.1") });
      const now = await time.latest();
      // Open target & selector so we specifically exercise the native-value guard
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), ethers.ZeroAddress, "0x00000000");

      const bobBefore = await ethers.provider.getBalance(bob.address);
      const execEth = account.interface.encodeFunctionData("execute", [
        bob.address,
        ethers.parseEther("0.01"),
        "0x",
      ]);
      const tx = await sendSponsoredUserOp({ callData: execEth, intentId: "native_eth_blocked" });
      const receipt = await tx.wait();
      const outcome = parseUserOpOutcome(receipt, entryPoint.interface, account.interface);

      expect(outcome.success).to.equal(false);
      expect(outcome.revertErrorName).to.equal("SessionNativeValueNotAllowed");
      expect(await ethers.provider.getBalance(bob.address)).to.equal(bobBefore);
    });

    it("enforces maxPerTxUsdc and dailyCapUsdc on transferFrom for open-selector session keys", async () => {
      const {
        entryPoint,
        usdc,
        aliceOwner,
        bob,
        aiAgent,
        attacker,
        account,
        accountAddr,
        usdcAddr,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      await usdc.mint(bob.address, USDC(100));
      await usdc.connect(bob).approve(accountAddr, USDC(100));

      const now = await time.latest();
      // Open selector (0x00000000) specifically exercises transferFrom decoding defense
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, "0x00000000");

      // Over per-tx limit (30 > 25) via transferFrom reverts cleanly
      const tf30 = usdc.interface.encodeFunctionData("transferFrom", [
        bob.address,
        attacker.address,
        USDC(30),
      ]);
      const exec30 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, tf30]);
      const blockedTx = await sendSponsoredUserOp({ callData: exec30, intentId: "tf_over_pertx" });
      const blockedReceipt = await blockedTx.wait();
      const blockedOutcome = parseUserOpOutcome(blockedReceipt, entryPoint.interface, account.interface);
      expect(blockedOutcome.success).to.equal(false);
      expect(blockedOutcome.revertErrorName).to.equal("SessionPerTxLimitExceeded");
      expect(await usdc.balanceOf(attacker.address)).to.equal(0n);

      // Within caps (20 <= 25) via transferFrom succeeds and consumes daily window quota
      const tf20 = usdc.interface.encodeFunctionData("transferFrom", [
        bob.address,
        attacker.address,
        USDC(20),
      ]);
      const exec20 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, tf20]);
      const okTx = await sendSponsoredUserOp({ callData: exec20, intentId: "tf_allowed" });
      const okReceipt = await okTx.wait();
      const okOutcome = parseUserOpOutcome(okReceipt, entryPoint.interface, account.interface);
      expect(okOutcome.success).to.equal(true);
      expect(await usdc.balanceOf(attacker.address)).to.equal(USDC(20));

      // Second transferFrom (20 + 25 = 45 > 40) reverts with SessionDailyCapExceeded
      const tf25 = usdc.interface.encodeFunctionData("transferFrom", [
        bob.address,
        attacker.address,
        USDC(25),
      ]);
      const exec25 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, tf25]);
      const capTx = await sendSponsoredUserOp({ callData: exec25, intentId: "tf_over_daily" });
      const capReceipt = await capTx.wait();
      const capOutcome = parseUserOpOutcome(capReceipt, entryPoint.interface, account.interface);
      expect(capOutcome.success).to.equal(false);
      expect(capOutcome.revertErrorName).to.equal("SessionDailyCapExceeded");
      expect(await usdc.balanceOf(attacker.address)).to.equal(USDC(20));
    });

    it("resets the rolling 24h session dailyCap window after time.increase(86401)", async () => {
      const {
        entryPoint,
        usdc,
        aliceOwner,
        bob,
        aiAgent,
        account,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      const now = await time.latest();
      // Set validUntil past 48h so expiry does not fire after jumping 24h+1s
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 172_800, USDC(25), USDC(40), usdcAddr, transferSelector);

      const transfer25 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(25)]);
      const exec25 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer25]);
      await sendSponsoredUserOp({ callData: exec25, intentId: "day1_tx1" });

      const transfer15 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(15)]);
      const exec15 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer15]);
      await sendSponsoredUserOp({ callData: exec15, intentId: "day1_tx2" });
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(40));

      // Still inside 24h window -> even 10 USDC exceeds 40 USDC cap
      const transfer10 = usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(10)]);
      const exec10 = account.interface.encodeFunctionData("execute", [usdcAddr, 0, transfer10]);
      const blockedTx = await sendSponsoredUserOp({ callData: exec10, intentId: "day1_blocked" });
      const blockedReceipt = await blockedTx.wait();
      const blockedOutcome = parseUserOpOutcome(blockedReceipt, entryPoint.interface, account.interface);
      expect(blockedOutcome.success).to.equal(false);
      expect(blockedOutcome.revertErrorName).to.equal("SessionDailyCapExceeded");
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(40));

      // Advance past rolling 24h window
      await time.increase(86401);

      const resetTx = await sendSponsoredUserOp({ callData: exec25, intentId: "day2_tx1" });
      const resetReceipt = await resetTx.wait();
      const resetOutcome = parseUserOpOutcome(resetReceipt, entryPoint.interface, account.interface);
      expect(resetOutcome.success).to.equal(true);
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(65));

      const policy = await account.sessionKeys(aiAgent.address);
      expect(policy.spentInWindow).to.equal(USDC(25));
    });
  });

  describe("SponsorPaymaster (Signature Binding, Bounds & Kill-Switch)", () => {
    it("rejects sponsorship with expired validUntil (AA32)", async () => {
      const { usdc, entryPoint, aliceOwner, bob, aiAgent, account, usdcAddr, transferSelector, sendSponsoredUserOp } =
        await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const exec = account.interface.encodeFunctionData("execute", [
        usdcAddr,
        0,
        usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]),
      ]);
      await expect(
        sendSponsoredUserOp({
          callData: exec,
          intentId: "pm_expired",
          validUntil: now - 1,
          validAfter: now - 60,
        })
      ).to.be.revertedWithCustomError(entryPoint, "FailedOp").withArgs(0, "AA32 paymaster expired or not due");
    });

    it("rejects sponsorship with future validAfter (AA32)", async () => {
      const { usdc, entryPoint, aliceOwner, bob, aiAgent, account, usdcAddr, transferSelector, sendSponsoredUserOp } =
        await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const exec = account.interface.encodeFunctionData("execute", [
        usdcAddr,
        0,
        usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]),
      ]);
      await expect(
        sendSponsoredUserOp({
          callData: exec,
          intentId: "pm_future",
          validAfter: now + 600,
          validUntil: now + 1200,
        })
      ).to.be.revertedWithCustomError(entryPoint, "FailedOp").withArgs(0, "AA32 paymaster expired or not due");
    });

    it("rejects sponsorship when intentIdHash is tampered after signing (AA34)", async () => {
      const { usdc, entryPoint, aliceOwner, bob, aiAgent, account, usdcAddr, transferSelector, sendSponsoredUserOp } =
        await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const exec = account.interface.encodeFunctionData("execute", [
        usdcAddr,
        0,
        usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]),
      ]);
      await expect(
        sendSponsoredUserOp({
          callData: exec,
          signedIntentIdHash: ethers.id("intent_original"),
          paymasterIntentIdHash: ethers.id("intent_tampered"),
        })
      ).to.be.revertedWithCustomError(entryPoint, "FailedOp").withArgs(0, "AA34 signature error");
    });

    it("rejects sponsorship signed by wrong verifyingSigner (AA34)", async () => {
      const {
        usdc,
        entryPoint,
        aliceOwner,
        bob,
        aiAgent,
        attacker,
        account,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const exec = account.interface.encodeFunctionData("execute", [
        usdcAddr,
        0,
        usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]),
      ]);
      await expect(
        sendSponsoredUserOp({
          callData: exec,
          intentId: "pm_wrong_signer",
          pmSigner: attacker,
        })
      ).to.be.revertedWithCustomError(entryPoint, "FailedOp").withArgs(0, "AA34 signature error");
    });

    it("rejects sponsorship when maxCost exceeds signed maxCostWei", async () => {
      const {
        usdc,
        entryPoint,
        paymaster,
        aliceOwner,
        bob,
        aiAgent,
        account,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const exec = account.interface.encodeFunctionData("execute", [
        usdcAddr,
        0,
        usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]),
      ]);
      await expectFailedOpWithInnerError(
        sendSponsoredUserOp({
          callData: exec,
          intentId: "pm_max_cost",
          maxCostWei: 1n,
        }),
        entryPoint,
        paymaster,
        "MaxCostExceeded"
      );
    });

    it("blocks sponsorship when paused kill-switch is activated and restricts pause()", async () => {
      const {
        usdc,
        entryPoint,
        paymaster,
        pauser,
        aliceOwner,
        bob,
        aiAgent,
        attacker,
        account,
        usdcAddr,
        transferSelector,
        sendSponsoredUserOp,
      } = await deployFundedAccountFixture();

      await expect(paymaster.connect(attacker).pause()).to.be.revertedWithCustomError(
        paymaster,
        "NotPauser"
      );

      await paymaster.connect(pauser).pause();
      const now = await time.latest();
      await account
        .connect(aliceOwner)
        .setSessionKey(aiAgent.address, now + 3600, USDC(25), USDC(40), usdcAddr, transferSelector);

      const exec = account.interface.encodeFunctionData("execute", [
        usdcAddr,
        0,
        usdc.interface.encodeFunctionData("transfer", [bob.address, USDC(5)]),
      ]);
      await expectFailedOpWithInnerError(
        sendSponsoredUserOp({ callData: exec, intentId: "pm_paused" }),
        entryPoint,
        paymaster,
        "SponsorshipPaused"
      );
    });

    it("reverts when non-owner attempts withdrawTo on SponsorPaymaster", async () => {
      const { paymaster, attacker } = await deployFixture();
      await expect(
        paymaster.connect(attacker).withdrawTo(attacker.address, ethers.parseEther("0.5"))
      )
        .to.be.revertedWithCustomError(paymaster, "OwnableUnauthorizedAccount")
        .withArgs(attacker.address);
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

    it("rejects unauthorized callers across privileged vault functions", async () => {
      const { vault, escrow, aliceOwner, attacker } = await deployFixture();
      const settlementRole = await vault.SETTLEMENT_ROLE();
      const pauserRole = await vault.PAUSER_ROLE();
      const adminRole = await vault.DEFAULT_ADMIN_ROLE();

      await expect(
        vault.connect(attacker).dispenseDeposit(ethers.id("unauth_dep"), aliceOwner.address, USDC(10), 0)
      )
        .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, settlementRole);

      await expect(
        vault.connect(attacker).refundWithdrawal(ethers.id("unauth_ref"), aliceOwner.address, USDC(10))
      )
        .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, settlementRole);

      await expect(
        vault
          .connect(attacker)
          .fundEscrowOnBehalf(
            ethers.id("unauth_esc"),
            await escrow.getAddress(),
            ethers.id("INV-UNAUTH"),
            aliceOwner.address,
            attacker.address,
            USDC(10),
            0
          )
      )
        .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, settlementRole);

      await expect(vault.connect(attacker).pause())
        .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, pauserRole);

      await expect(vault.connect(attacker).withdrawFees(attacker.address, 1n))
        .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, adminRole);

      await expect(vault.connect(attacker).withdrawLiquidityToTreasury(attacker.address, 1n))
        .to.be.revertedWithCustomError(vault, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, adminRole);
    });

    it("resets dailyOutflowLimit window after 24h", async () => {
      const { vault, operator, aliceOwner } = await deployFixture();
      await vault
        .connect(operator)
        .dispenseDeposit(ethers.id("outflow_day1"), aliceOwner.address, USDC(40_000), 0);
      expect(await vault.remainingDailyOutflow()).to.equal(USDC(10_000));

      await expect(
        vault
          .connect(operator)
          .dispenseDeposit(ethers.id("outflow_day1_over"), aliceOwner.address, USDC(15_000), 0)
      ).to.be.revertedWithCustomError(vault, "DailyOutflowLimitExceeded");

      await time.increase(86401);
      expect(await vault.remainingDailyOutflow()).to.equal(USDC(50_000));

      await vault
        .connect(operator)
        .dispenseDeposit(ethers.id("outflow_day2"), aliceOwner.address, USDC(15_000), 0);
      expect(await vault.remainingDailyOutflow()).to.equal(USDC(35_000));
    });

    it("caps withdrawFees strictly at accruedFees", async () => {
      const { usdc, vault, admin, operator, aliceOwner } = await deployFixture();
      await vault
        .connect(operator)
        .dispenseDeposit(ethers.id("fee_cap_dep"), aliceOwner.address, USDC(100), USDC(5));

      await expect(vault.connect(admin).withdrawFees(admin.address, USDC(6)))
        .to.be.revertedWithCustomError(vault, "InsufficientFees")
        .withArgs(USDC(6), USDC(5));

      const before = await usdc.balanceOf(admin.address);
      await expect(vault.connect(admin).withdrawFees(admin.address, USDC(5)))
        .to.emit(vault, "FeesWithdrawn")
        .withArgs(admin.address, USDC(5));
      expect((await usdc.balanceOf(admin.address)) - before).to.equal(USDC(5));
      expect(await vault.accruedFees()).to.equal(0n);

      await expect(vault.connect(admin).withdrawFees(admin.address, 1n))
        .to.be.revertedWithCustomError(vault, "InsufficientFees")
        .withArgs(1n, 0n);
    });

    it("prevents withdrawLiquidityToTreasury from draining accruedFees", async () => {
      const { vault, admin, operator, aliceOwner } = await deployFixture();
      // Vault starts with 1,000,000 USDC; dispense 100 net with 25 fee recorded.
      await vault
        .connect(operator)
        .dispenseDeposit(ethers.id("fee_reserve_dep"), aliceOwner.address, USDC(100), USDC(25));

      const unreserved = USDC(999_875); // 999,900 balance - 25 accruedFees
      await expect(vault.connect(admin).withdrawLiquidityToTreasury(admin.address, unreserved + 1n))
        .to.be.revertedWithCustomError(vault, "InsufficientUnreservedBalance")
        .withArgs(unreserved + 1n, unreserved);

      await expect(vault.connect(admin).withdrawLiquidityToTreasury(admin.address, unreserved))
        .to.emit(vault, "LiquidityWithdrawn")
        .withArgs(admin.address, unreserved);

      expect(await vault.vaultBalance()).to.equal(USDC(25));
      expect(await vault.accruedFees()).to.equal(USDC(25));
    });

    it("reverts refundWithdrawal on mismatched amount or mismatched sender", async () => {
      const { usdc, vault, operator, aliceOwner, attacker } = await deployFixture();
      await vault
        .connect(operator)
        .dispenseDeposit(ethers.id("seed_alice"), aliceOwner.address, USDC(100), 0);

      const wdIntent = ethers.id("wd_mismatch");
      await usdc.connect(aliceOwner).approve(await vault.getAddress(), USDC(40));
      await vault.receiveWithdrawal(wdIntent, aliceOwner.address, USDC(40));

      // Mismatched amount
      await expect(
        vault.connect(operator).refundWithdrawal(wdIntent, aliceOwner.address, USDC(39))
      )
        .to.be.revertedWithCustomError(vault, "WithdrawalNotRecorded")
        .withArgs(wdIntent);

      // Mismatched sender/recipient
      await expect(
        vault.connect(operator).refundWithdrawal(wdIntent, attacker.address, USDC(40))
      )
        .to.be.revertedWithCustomError(vault, "WithdrawalNotRecorded")
        .withArgs(wdIntent);

      // Exact match still works
      await vault.connect(operator).refundWithdrawal(wdIntent, aliceOwner.address, USDC(40));
      expect(await usdc.balanceOf(aliceOwner.address)).to.equal(USDC(100));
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

    it("freezes auto-release once disputeInvoice is called", async () => {
      const { vault, escrow, operator, aliceOwner, bob } = await deployFixture();
      const invId = ethers.id("INV-DISPUTE-FREEZE");
      const autoReleaseAt = (await time.latest()) + 3600;

      await vault
        .connect(operator)
        .fundEscrowOnBehalf(
          ethers.id("intent_inv_freeze"),
          await escrow.getAddress(),
          invId,
          aliceOwner.address,
          bob.address,
          USDC(500),
          autoReleaseAt
        );

      await expect(escrow.connect(bob).disputeInvoice(invId, ethers.id("QUALITY_ISSUE")))
        .to.emit(escrow, "InvoiceDisputed")
        .withArgs(invId, bob.address, ethers.id("QUALITY_ISSUE"));

      // Advance past autoReleaseAt — neither payee nor payerRef can release disputed escrow
      await time.increase(3601);
      await expect(escrow.connect(aliceOwner).releaseInvoice(invId)).to.be.revertedWithCustomError(
        escrow,
        "NotAuthorized"
      );
      await expect(escrow.connect(bob).releaseInvoice(invId)).to.be.revertedWithCustomError(
        escrow,
        "NotAuthorized"
      );
    });

    it("allows operator to refund a disputed escrow strictly via pull claim", async () => {
      const { usdc, escrow, operator, aliceOwner, bob, attacker } = await deployFixture();
      await usdc.mint(bob.address, USDC(300));
      await usdc.connect(bob).approve(await escrow.getAddress(), USDC(300));

      const invId = ethers.id("INV-DISPUTE-REFUND");
      await escrow.connect(bob).fundInvoice(invId, aliceOwner.address, USDC(300), 0);
      await escrow.connect(aliceOwner).disputeInvoice(invId, ethers.id("SCOPE_MISMATCH"));

      // Non-operator cannot refund
      const operatorRole = await escrow.OPERATOR_ROLE();
      await expect(escrow.connect(attacker).refundInvoice(invId))
        .to.be.revertedWithCustomError(escrow, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, operatorRole);

      // Operator marks refunded; funds are credited to pull claimableBalance (not pushed)
      await expect(escrow.connect(operator).refundInvoice(invId))
        .to.emit(escrow, "InvoiceRefunded")
        .withArgs(invId, bob.address, USDC(300));

      expect(await usdc.balanceOf(bob.address)).to.equal(0n);
      expect(await escrow.claimableBalance(bob.address)).to.equal(USDC(300));
      expect(await escrow.totalClaimable()).to.equal(USDC(300));

      await expect(escrow.connect(bob).claim())
        .to.emit(escrow, "BalanceClaimed")
        .withArgs(bob.address, USDC(300));
      expect(await usdc.balanceOf(bob.address)).to.equal(USDC(300));
      expect(await escrow.claimableBalance(bob.address)).to.equal(0n);
      expect(await escrow.totalClaimable()).to.equal(0n);
    });

    it("rejects setFeeConfig above 500 bps hard ceiling and allows up to 500 bps", async () => {
      const { escrow, admin, attacker } = await deployFixture();

      await expect(escrow.connect(admin).setFeeConfig(admin.address, 501))
        .to.be.revertedWithCustomError(escrow, "FeeTooHigh")
        .withArgs(501, 500);

      await expect(escrow.connect(attacker).setFeeConfig(attacker.address, 100))
        .to.be.revertedWithCustomError(escrow, "AccessControlUnauthorizedAccount")
        .withArgs(attacker.address, await escrow.DEFAULT_ADMIN_ROLE());

      await expect(escrow.connect(admin).setFeeConfig(admin.address, 500))
        .to.emit(escrow, "FeeConfigUpdated")
        .withArgs(admin.address, 500);
      expect(await escrow.protocolFeeBps()).to.equal(500);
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
    async function signMintPermit(
      creds: { getAddress(): Promise<string> },
      signer: any,
      to: string,
      credentialType: string,
      metadataURI: string,
      nonce: number,
      deadline: number
    ) {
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
      return signer.signTypedData(domain, types, {
        to,
        credentialType,
        metadataURI,
        nonce,
        deadline,
      });
    }

    it("mints with EIP-712 signature, blocks replay & transfers, supports revocation", async () => {
      const { creds, issuer, aliceOwner, bob } = await deployFixture();
      const credType = ethers.id("VERIFIED_FREELANCER");
      const uri = "ipfs://iw3/cred/1.json";
      const deadline = (await time.latest()) + 3600;
      const sig = await signMintPermit(creds, issuer, aliceOwner.address, credType, uri, 1, deadline);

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

    it("reverts mintWithPermit when EIP-712 deadline has expired", async () => {
      const { creds, issuer, aliceOwner } = await deployFixture();
      const credType = ethers.id("FOUNDER_PASS");
      const uri = "ipfs://iw3/cred/expired.json";
      const deadline = (await time.latest()) + 60;
      const sig = await signMintPermit(creds, issuer, aliceOwner.address, credType, uri, 2, deadline);

      await time.increase(61);
      await expect(
        creds.mintWithPermit(aliceOwner.address, credType, uri, 2, deadline, sig)
      )
        .to.be.revertedWithCustomError(creds, "SignatureExpired")
        .withArgs(deadline);
    });

    it("reverts mintWithPermit when signed by an unauthorized issuer", async () => {
      const { creds, aliceOwner, attacker } = await deployFixture();
      const credType = ethers.id("TEN_SETTLED_INVOICES");
      const uri = "ipfs://iw3/cred/forged.json";
      const deadline = (await time.latest()) + 3600;
      const sig = await signMintPermit(creds, attacker, aliceOwner.address, credType, uri, 3, deadline);

      await expect(
        creds.mintWithPermit(aliceOwner.address, credType, uri, 3, deadline, sig)
      )
        .to.be.revertedWithCustomError(creds, "UnauthorizedIssuer")
        .withArgs(attacker.address);
    });

    it("reports ERC-5192 supportsInterface(0xb45a3c0e) == true", async () => {
      const { creds } = await deployFixture();
      expect(await creds.supportsInterface("0xb45a3c0e")).to.equal(true);  // ERC-5192
      expect(await creds.supportsInterface("0x80ac58cd")).to.equal(true);  // ERC-721
      expect(await creds.supportsInterface("0x7965db0b")).to.equal(true);  // AccessControl
      expect(await creds.supportsInterface("0xffffffff")).to.equal(false); // Unsupported
    });
  });
});
