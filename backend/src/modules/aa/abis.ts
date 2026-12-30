export const ENTRY_POINT_V07_ABI = [
  "function getNonce(address sender, uint192 key) view returns (uint256 nonce)",
  "function balanceOf(address account) view returns (uint256)",
  "function getUserOpHash(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp) view returns (bytes32)",
  "function handleOps(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] ops, address beneficiary)",
] as const;

export const INVISIBLE_ACCOUNT_FACTORY_ABI = [
  "function predictAddress(address owner, bytes32 userSalt) view returns (address)",
  "function getAddress(address owner, bytes32 userSalt) view returns (address)",
  "function createAccount(address owner, bytes32 userSalt) returns (address)",
  "event AccountDeployed(address indexed account, address indexed owner, bytes32 indexed salt)",
] as const;

export const INVISIBLE_ACCOUNT_ABI = [
  "function owner() view returns (address)",
  "function execute(address dest, uint256 value, bytes func)",
  "function executeBatch(address[] dest, uint256[] value, bytes[] func)",
  "function setSessionKey(address key, uint48 validUntil, uint128 maxPerTxUsdc, uint128 dailyCapUsdc, address allowedTarget, bytes4 allowedSelector)",
  "function revokeSessionKey(address key)",
  "function sessionKeys(address key) view returns (bool active, uint48 validUntil, uint128 maxPerTxUsdc, uint128 dailyCapUsdc, uint128 spentInWindow, uint48 windowStart, address allowedTarget, bytes4 allowedSelector)",
] as const;

export const SPONSOR_PAYMASTER_ABI = [
  "function getHash(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp, uint48 validUntil, uint48 validAfter, uint128 maxCostWei, uint8 gasTier, bytes32 intentIdHash) view returns (bytes32)",
  "function getDeposit() view returns (uint256)",
  "function totalSponsoredOps() view returns (uint256)",
  "function totalGasSponsoredWei() view returns (uint256)",
  "function paused() view returns (bool)",
  "function pause()",
  "function unpause()",
  "event UserOpSponsored(address indexed sender, bytes32 indexed intentIdHash, uint8 gasTier, uint256 actualGasCost, uint256 actualUserOpFeePerGas, uint8 mode)",
] as const;

export const SETTLEMENT_VAULT_ABI = [
  "function vaultBalance() view returns (uint256)",
  "function accruedFees() view returns (uint256)",
  "function remainingDailyOutflow() view returns (uint256)",
  "function paused() view returns (bool)",
  "function pause()",
  "function unpause()",
  "function dispenseDeposit(bytes32 intentId, address recipient, uint256 netAmount, uint256 feeAmount)",
  "function receiveWithdrawal(bytes32 intentId, address from, uint256 amount)",
  "function refundWithdrawal(bytes32 intentId, address recipient, uint256 amount)",
  "function fundEscrowOnBehalf(bytes32 intentId, address escrowContract, bytes32 invoiceId, address payee, address payerRef, uint256 amount, uint64 autoReleaseAt)",
  "event DepositDispensed(bytes32 indexed intentId, address indexed recipient, uint256 netAmount, uint256 feeAmount)",
  "event WithdrawalReceived(bytes32 indexed intentId, address indexed sender, uint256 amount)",
  "event WithdrawalRefunded(bytes32 indexed intentId, address indexed recipient, uint256 amount)",
  "event EscrowFundedFromVault(bytes32 indexed intentId, address indexed escrow, bytes32 indexed invoiceId, uint256 amount)",
] as const;

export const INVOICE_ESCROW_ABI = [
  "function fundInvoice(bytes32 invoiceId, address payee, uint256 amount, uint64 autoReleaseAt)",
  "function markDelivered(bytes32 invoiceId)",
  "function disputeInvoice(bytes32 invoiceId, bytes32 reasonHash)",
  "function releaseInvoice(bytes32 invoiceId)",
  "function refundInvoice(bytes32 invoiceId)",
  "function claim()",
  "function claimFor(address account)",
  "function claimableBalance(address account) view returns (uint256)",
  "function totalClaimable() view returns (uint256)",
  "event InvoiceFunded(bytes32 indexed invoiceId, address indexed payer, address indexed payee, uint256 amount, uint256 feeAmount, uint64 autoReleaseAt, bool viaVault)",
  "event InvoiceReleased(bytes32 indexed invoiceId, address indexed payee, uint256 netAmount, uint256 feeAmount)",
  "event InvoiceRefunded(bytes32 indexed invoiceId, address indexed refundedTo, uint256 amount)",
] as const;

export const CREDENTIAL_REGISTRY_ABI = [
  "function mintWithPermit(address to, bytes32 credentialType, string metadataURI, uint256 nonce, uint256 deadline, bytes issuerSignature) returns (uint256)",
  "function revoke(uint256 tokenId, bytes32 reasonHash)",
  "function isValid(uint256 tokenId) view returns (bool)",
  "function locked(uint256 tokenId) view returns (bool)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event CredentialIssued(uint256 indexed tokenId, address indexed recipient, bytes32 indexed credentialType, string metadataURI)",
  "event CredentialRevoked(uint256 indexed tokenId, bytes32 reasonHash)",
] as const;

export const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function decimals() view returns (uint8)",
] as const;
