import { ethers } from "ethers";
import { getEnv, hasOnChainConfig } from "../../config/env";
import { getSepoliaProvider, getSingleJsonRpcProvider } from "../../utils/provider";
import { prisma } from "../../db/prisma";
import {
  CREDENTIAL_REGISTRY_ABI,
  ENTRY_POINT_V07_ABI,
  ERC20_ABI,
  INVISIBLE_ACCOUNT_ABI,
  INVISIBLE_ACCOUNT_FACTORY_ABI,
  INVOICE_ESCROW_ABI,
  SETTLEMENT_VAULT_ABI,
  SPONSOR_PAYMASTER_ABI,
} from "./abis";
import { logger } from "../../utils/logger";

export interface ExecutionProof {
  simulated: boolean;
  userOpHash?: string;
  txHash: string;
  blockNumber: bigint;
  gasPaidWei: bigint;
  paymasterUsed: boolean;
}

export interface PackedUserOp {
  sender: string;
  nonce: bigint;
  initCode: string;
  callData: string;
  accountGasLimits: string;
  preVerificationGas: bigint;
  gasFees: string;
  paymasterAndData: string;
  signature: string;
}

function packTwoUint128(high: bigint, low: bigint): string {
  return ethers.solidityPacked(["uint128", "uint128"], [high, low]);
}

function deterministicMockHash(seed: string): string {
  return ethers.id(`iw3_sim_${seed}_${Date.now()}`);
}

/**
 * Computes counterfactual ERC-4337 CREATE2 address (or deterministic local address if contracts unset).
 */
export async function computeSmartWalletAddress(
  ownerAddress: string,
  saltHex: string
): Promise<string> {
  const env = getEnv();
  if (hasOnChainConfig() && env.ACCOUNT_FACTORY_ADDRESS) {
    try {
      const provider = getSepoliaProvider();
      const factory = new ethers.Contract(
        env.ACCOUNT_FACTORY_ADDRESS,
        INVISIBLE_ACCOUNT_FACTORY_ABI,
        provider
      );
      return await factory.predictAddress(ownerAddress, saltHex);
    } catch (err) {
      logger.warn("Factory getAddress RPC fallback", { err: String(err) });
    }
  }
  const derived = ethers.keccak256(
    ethers.solidityPacked(["address", "bytes32", "string"], [ownerAddress, saltHex, "IW3_V2_AA"])
  );
  return ethers.getAddress("0x" + derived.slice(26));
}

/**
 * Signs an EIP-712 / chainId-bound CredentialRegistry mint permit.
 */
export async function signCredentialMintPermit(params: {
  to: string;
  credentialType: string;
  metadataURI: string;
  nonce: bigint;
  deadline: bigint;
}): Promise<string> {
  const env = getEnv();
  if (!env.CREDENTIAL_ISSUER_PRIVATE_KEY || !env.CREDENTIAL_REGISTRY_ADDRESS) {
    // Ephemeral deterministic signature when running without deployed Sepolia env
    return ethers.id(`sim_cred_sig_${params.to}_${params.nonce}`);
  }
  const wallet = new ethers.Wallet(env.CREDENTIAL_ISSUER_PRIVATE_KEY);
  const domain = {
    name: "InvisibleWeb3CredentialRegistry",
    version: "2",
    chainId: env.CHAIN_ID,
    verifyingContract: env.CREDENTIAL_REGISTRY_ADDRESS,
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
  return wallet.signTypedData(domain, types, {
    to: params.to,
    credentialType: ethers.id(params.credentialType),
    metadataURI: params.metadataURI,
    nonce: params.nonce,
    deadline: params.deadline,
  });
}

/**
 * DB-backed mutex nonce manager preventing concurrent relayer nonce collisions on Sepolia.
 */
async function withRelayerNonce<T>(
  signer: ethers.Wallet,
  fn: (nonce: number) => Promise<T>
): Promise<T> {
  const address = signer.address.toLowerCase();
  const nonce = await prisma.$transaction(async (tx) => {
    const chainNonce = BigInt(await signer.provider!.getTransactionCount(signer.address, "pending"));
    const row = await tx.relayerNonce.findUnique({ where: { address } });
    const next = row && row.nextNonce > chainNonce ? row.nextNonce : chainNonce;
    await tx.relayerNonce.upsert({
      where: { address },
      create: { address, nextNonce: next + 1n },
      update: { nextNonce: next + 1n },
    });
    return Number(next);
  });
  return fn(nonce);
}

/**
 * Builds, Paymaster-signs, and dispatches a sponsored ERC-4337 v0.7 UserOperation.
 * Supports external Pimlico/Alchemy Bundler RPC when BUNDLER_RPC_URL is configured,
 * falling back cleanly to the nonce-locked ManagedRelayerAdapter calling EntryPoint.handleOps().
 */
export async function executeSponsoredUserOp(params: {
  intentId: string;
  sender: string;
  ownerAddress: string;
  ownerPrivateKey: string;
  walletSalt: string;
  target: string;
  value?: bigint;
  data: string;
  gasTier?: number;
  sessionPrivateKey?: string;
}): Promise<ExecutionProof> {
  const env = getEnv();
  if (
    !hasOnChainConfig() ||
    !env.VERIFYING_SIGNER_PRIVATE_KEY ||
    !env.RELAYER_PRIVATE_KEY
  ) {
    return {
      simulated: true,
      userOpHash: deterministicMockHash(`uop_${params.intentId}`),
      txHash: deterministicMockHash(`tx_${params.intentId}`),
      blockNumber: BigInt(7_250_000 + Math.floor(Math.random() * 1000)),
      gasPaidWei: ethers.parseEther("0.00018"),
      paymasterUsed: true,
    };
  }

  const provider = getSingleJsonRpcProvider();
  const relayer = new ethers.Wallet(env.RELAYER_PRIVATE_KEY, provider);
  const verifyingSigner = new ethers.Wallet(env.VERIFYING_SIGNER_PRIVATE_KEY);
  const signingKey = new ethers.Wallet(params.sessionPrivateKey || params.ownerPrivateKey);

  const entryPoint = new ethers.Contract(env.ENTRY_POINT_ADDRESS, ENTRY_POINT_V07_ABI, relayer);
  const factoryIface = new ethers.Interface(INVISIBLE_ACCOUNT_FACTORY_ABI);
  const accountIface = new ethers.Interface(INVISIBLE_ACCOUNT_ABI);
  const paymaster = new ethers.Contract(env.SPONSOR_PAYMASTER_ADDRESS, SPONSOR_PAYMASTER_ABI, provider);

  const code = await provider.getCode(params.sender);
  const initCode =
    code === "0x"
      ? ethers.concat([
          env.ACCOUNT_FACTORY_ADDRESS,
          factoryIface.encodeFunctionData("createAccount", [params.ownerAddress, params.walletSalt]),
        ])
      : "0x";

  const callData = accountIface.encodeFunctionData("execute", [
    params.target,
    params.value ?? 0n,
    params.data,
  ]);

  const nonce: bigint = await entryPoint.getNonce(params.sender, 0);
  const feeData = await provider.getFeeData();
  const maxPriority = feeData.maxPriorityFeePerGas ?? ethers.parseUnits("1.5", "gwei");
  const maxFee = feeData.maxFeePerGas ?? ethers.parseUnits("25", "gwei");

  const accountGasLimits = packTwoUint128(350_000n, 350_000n);
  const gasFees = packTwoUint128(maxPriority, maxFee);
  const preVerificationGas = 75_000n;

  const baseUserOp: PackedUserOp = {
    sender: params.sender,
    nonce,
    initCode,
    callData,
    accountGasLimits,
    preVerificationGas,
    gasFees,
    paymasterAndData: "0x",
    signature: "0x",
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const validUntil = nowSec + 180;
  const validAfter = nowSec - 10;
  const maxCostWei = ethers.parseEther("0.05");
  const gasTier = params.gasTier ?? 1;
  const intentIdHash = ethers.id(params.intentId);

  const pmHash: string = await paymaster.getHash(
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
    [env.SPONSOR_PAYMASTER_ADDRESS, 200_000n, 100_000n, pmConfig, pmSig]
  );

  const opWithPm: PackedUserOp = { ...baseUserOp, paymasterAndData };
  const userOpHash: string = await entryPoint.getUserOpHash(opWithPm);
  const signature = await signingKey.signMessage(ethers.getBytes(userOpHash));
  const finalOp: PackedUserOp = { ...opWithPm, signature };

  // Prefer external ERC-4337 Bundler RPC when configured
  if (env.BUNDLER_RPC_URL) {
    const receipt = await sendViaExternalBundler(env.BUNDLER_RPC_URL, env.ENTRY_POINT_ADDRESS, finalOp);
    return {
      simulated: false,
      userOpHash,
      txHash: receipt.txHash,
      blockNumber: receipt.blockNumber,
      gasPaidWei: receipt.actualGasCost,
      paymasterUsed: true,
    };
  }

  // Isolated nonce-locked ManagedRelayerFallback calling EntryPoint.handleOps
  const tx = await withRelayerNonce(relayer, (txNonce) =>
    entryPoint.handleOps([finalOp], relayer.address, { nonce: txNonce })
  );
  const receipt = await tx.wait(1);
  return {
    simulated: false,
    userOpHash,
    txHash: receipt.hash,
    blockNumber: BigInt(receipt.blockNumber),
    gasPaidWei: BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? maxFee),
    paymasterUsed: true,
  };
}

async function sendViaExternalBundler(
  bundlerUrl: string,
  entryPointAddress: string,
  op: PackedUserOp
): Promise<{ txHash: string; blockNumber: bigint; actualGasCost: bigint }> {
  const rpcBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendUserOperation",
    params: [
      {
        sender: op.sender,
        nonce: ethers.toBeHex(op.nonce),
        callData: op.callData,
        preVerificationGas: ethers.toBeHex(op.preVerificationGas),
        accountGasLimits: op.accountGasLimits,
        gasFees: op.gasFees,
        paymasterAndData: op.paymasterAndData,
        signature: op.signature,
      },
      entryPointAddress,
    ],
  };

  const res = await fetch(bundlerUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(rpcBody),
  });
  const json = (await res.json()) as { result?: string; error?: { message: string } };
  if (json.error || !json.result) {
    throw new Error(`Bundler error: ${json.error?.message || "missing userOpHash"}`);
  }
  const opHash = json.result;

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const poll = await fetch(bundlerUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "eth_getUserOperationReceipt",
        params: [opHash],
      }),
    });
    const pj = (await poll.json()) as { result?: any };
    if (pj.result?.receipt?.transactionHash) {
      return {
        txHash: pj.result.receipt.transactionHash,
        blockNumber: BigInt(pj.result.receipt.blockNumber),
        actualGasCost: BigInt(pj.result.actualGasCost || "0"),
      };
    }
  }
  throw new Error(`Timed out waiting for UserOperation receipt: ${opHash}`);
}

/**
 * Operator helper: SettlementVault calls (dispenseDeposit, refundWithdrawal, fundEscrowOnBehalf)
 */
export async function executeVaultDispense(
  intentId: string,
  recipient: string,
  netUsdc: bigint,
  feeUsdc: bigint
): Promise<ExecutionProof> {
  const env = getEnv();
  if (!hasOnChainConfig() || !env.SETTLEMENT_OPERATOR_PRIVATE_KEY) {
    return {
      simulated: true,
      txHash: deterministicMockHash(`vault_dispense_${intentId}`),
      blockNumber: BigInt(7_250_000 + Math.floor(Math.random() * 1000)),
      gasPaidWei: ethers.parseEther("0.00014"),
      paymasterUsed: false,
    };
  }
  const provider = getSingleJsonRpcProvider();
  const operator = new ethers.Wallet(env.SETTLEMENT_OPERATOR_PRIVATE_KEY, provider);
  const vault = new ethers.Contract(env.SETTLEMENT_VAULT_ADDRESS, SETTLEMENT_VAULT_ABI, operator);
  const tx = await withRelayerNonce(operator, (nonce) =>
    vault.dispenseDeposit(ethers.id(intentId), recipient, netUsdc, feeUsdc, { nonce })
  );
  const receipt = await tx.wait(1);
  return {
    simulated: false,
    txHash: receipt.hash,
    blockNumber: BigInt(receipt.blockNumber),
    gasPaidWei: BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n),
    paymasterUsed: false,
  };
}

export async function executeVaultRefundWithdrawal(
  intentId: string,
  recipient: string,
  amountUsdc: bigint
): Promise<ExecutionProof> {
  const env = getEnv();
  if (!hasOnChainConfig() || !env.SETTLEMENT_OPERATOR_PRIVATE_KEY) {
    return {
      simulated: true,
      txHash: deterministicMockHash(`vault_refund_${intentId}`),
      blockNumber: BigInt(7_250_000 + Math.floor(Math.random() * 1000)),
      gasPaidWei: ethers.parseEther("0.00012"),
      paymasterUsed: false,
    };
  }
  const provider = getSingleJsonRpcProvider();
  const operator = new ethers.Wallet(env.SETTLEMENT_OPERATOR_PRIVATE_KEY, provider);
  const vault = new ethers.Contract(env.SETTLEMENT_VAULT_ADDRESS, SETTLEMENT_VAULT_ABI, operator);
  const tx = await withRelayerNonce(operator, (nonce) =>
    vault.refundWithdrawal(ethers.id(intentId), recipient, amountUsdc, { nonce })
  );
  const receipt = await tx.wait(1);
  return {
    simulated: false,
    txHash: receipt.hash,
    blockNumber: BigInt(receipt.blockNumber),
    gasPaidWei: BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n),
    paymasterUsed: false,
  };
}

export async function executeVaultFundEscrow(params: {
  intentId: string;
  chainInvoiceId: string;
  payee: string;
  payerRef: string;
  amountUsdc: bigint;
  autoReleaseAtSec: bigint;
}): Promise<ExecutionProof> {
  const env = getEnv();
  if (!hasOnChainConfig() || !env.SETTLEMENT_OPERATOR_PRIVATE_KEY) {
    return {
      simulated: true,
      txHash: deterministicMockHash(`escrow_fund_${params.intentId}`),
      blockNumber: BigInt(7_250_000 + Math.floor(Math.random() * 1000)),
      gasPaidWei: ethers.parseEther("0.00016"),
      paymasterUsed: false,
    };
  }
  const provider = getSingleJsonRpcProvider();
  const operator = new ethers.Wallet(env.SETTLEMENT_OPERATOR_PRIVATE_KEY, provider);
  const vault = new ethers.Contract(env.SETTLEMENT_VAULT_ADDRESS, SETTLEMENT_VAULT_ABI, operator);
  const tx = await withRelayerNonce(operator, (nonce) =>
    vault.fundEscrowOnBehalf(
      ethers.id(params.intentId),
      env.INVOICE_ESCROW_ADDRESS,
      params.chainInvoiceId,
      params.payee,
      params.payerRef,
      params.amountUsdc,
      params.autoReleaseAtSec,
      { nonce }
    )
  );
  const receipt = await tx.wait(1);
  return {
    simulated: false,
    txHash: receipt.hash,
    blockNumber: BigInt(receipt.blockNumber),
    gasPaidWei: BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n),
    paymasterUsed: false,
  };
}

export async function executeEscrowRelease(
  chainInvoiceId: string,
  payeeAddress: string
): Promise<ExecutionProof> {
  const env = getEnv();
  if (!hasOnChainConfig() || !env.SETTLEMENT_OPERATOR_PRIVATE_KEY) {
    return {
      simulated: true,
      txHash: deterministicMockHash(`escrow_release_${chainInvoiceId}`),
      blockNumber: BigInt(7_250_000 + Math.floor(Math.random() * 1000)),
      gasPaidWei: ethers.parseEther("0.00013"),
      paymasterUsed: false,
    };
  }
  const provider = getSingleJsonRpcProvider();
  const operator = new ethers.Wallet(env.SETTLEMENT_OPERATOR_PRIVATE_KEY, provider);
  const escrow = new ethers.Contract(env.INVOICE_ESCROW_ADDRESS, INVOICE_ESCROW_ABI, operator);
  const tx = await withRelayerNonce(operator, (nonce) =>
    escrow.releaseInvoice(chainInvoiceId, { nonce })
  );
  const receipt = await tx.wait(1);
  // Also trigger permissionless pull claimFor so payee receives USDC immediately (still pull-safe!).
  const claimTx = await withRelayerNonce(operator, (nonce) =>
    escrow.claimFor(payeeAddress, { nonce })
  );
  await claimTx.wait(1);
  return {
    simulated: false,
    txHash: receipt.hash,
    blockNumber: BigInt(receipt.blockNumber),
    gasPaidWei: BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n),
    paymasterUsed: false,
  };
}

export async function executeEscrowRefund(
  chainInvoiceId: string,
  refundRecipient: string
): Promise<ExecutionProof> {
  const env = getEnv();
  if (!hasOnChainConfig() || !env.SETTLEMENT_OPERATOR_PRIVATE_KEY) {
    return {
      simulated: true,
      txHash: deterministicMockHash(`escrow_refund_${chainInvoiceId}`),
      blockNumber: BigInt(7_250_000 + Math.floor(Math.random() * 1000)),
      gasPaidWei: ethers.parseEther("0.00013"),
      paymasterUsed: false,
    };
  }
  const provider = getSingleJsonRpcProvider();
  const operator = new ethers.Wallet(env.SETTLEMENT_OPERATOR_PRIVATE_KEY, provider);
  const escrow = new ethers.Contract(env.INVOICE_ESCROW_ADDRESS, INVOICE_ESCROW_ABI, operator);
  const tx = await withRelayerNonce(operator, (nonce) =>
    escrow.refundInvoice(chainInvoiceId, { nonce })
  );
  const receipt = await tx.wait(1);
  // Pull-safe refund claim when the refund recipient is an address (not skipping vault/wallet claim)
  const claimTx = await withRelayerNonce(operator, (nonce) =>
    escrow.claimFor(refundRecipient, { nonce })
  );
  await claimTx.wait(1);
  return {
    simulated: false,
    txHash: receipt.hash,
    blockNumber: BigInt(receipt.blockNumber),
    gasPaidWei: BigInt(receipt.gasUsed) * BigInt(receipt.gasPrice ?? 0n),
    paymasterUsed: false,
  };
}

export async function readOnChainSolvencyMetrics(): Promise<{
  vaultBalanceUsdc: bigint;
  escrowBalanceUsdc: bigint;
  paymasterEthWei: bigint;
  remainingOutflowUsdc: bigint;
  totalSponsoredOps: bigint;
  simulated: boolean;
}> {
  const env = getEnv();
  if (!hasOnChainConfig()) {
    return {
      vaultBalanceUsdc: 1_000_000_000000n,
      escrowBalanceUsdc: 0n,
      paymasterEthWei: ethers.parseEther("0.35"),
      remainingOutflowUsdc: 50_000_000000n,
      totalSponsoredOps: 0n,
      simulated: true,
    };
  }
  const provider = getSepoliaProvider();
  const vault = new ethers.Contract(env.SETTLEMENT_VAULT_ADDRESS, SETTLEMENT_VAULT_ABI, provider);
  const usdc = new ethers.Contract(env.USDC_ADDRESS, ERC20_ABI, provider);
  const paymaster = new ethers.Contract(env.SPONSOR_PAYMASTER_ADDRESS, SPONSOR_PAYMASTER_ABI, provider);

  const [vaultBal, escrowBal, pmDeposit, remaining, sponsoredOps] = await Promise.all([
    vault.vaultBalance() as Promise<bigint>,
    usdc.balanceOf(env.INVOICE_ESCROW_ADDRESS) as Promise<bigint>,
    paymaster.getDeposit() as Promise<bigint>,
    vault.remainingDailyOutflow() as Promise<bigint>,
    paymaster.totalSponsoredOps() as Promise<bigint>,
  ]);

  return {
    vaultBalanceUsdc: vaultBal,
    escrowBalanceUsdc: escrowBal,
    paymasterEthWei: pmDeposit,
    remainingOutflowUsdc: remaining,
    totalSponsoredOps: sponsoredOps,
    simulated: false,
  };
}

export { ERC20_ABI, CREDENTIAL_REGISTRY_ABI, INVISIBLE_ACCOUNT_ABI, SETTLEMENT_VAULT_ABI };
