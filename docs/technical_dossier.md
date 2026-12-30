# Technical Dossier — Invisible Web3 v2 (Programmable Payments OS)

> **Architecture State:** v2 Redesign Complete on branch `feat/v2-redesign` (Ready for Sepolia deployment + Vercel/Railway launch)  
> **Target Network:** Ethereum Sepolia (`chainId: 11155111`, EntryPoint v0.7: `0x0000000071727De22E5E9d8BAf0edAc6f37da032`)  
> **Stablecoin Mode:** `USDC_MODE=test` (`TestUSDC.sol`, 6 dec, initial vault seed only) or `USDC_MODE=circle` (official Circle Sepolia USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`)

## Core Problem & Redesign Thesis

v1 proved the concept of gasless UPI-native Web3 payments but relied on manual admin UTR approval, a single-entry `Float` SQLite ledger, `mint()` calls during off-ramp withdrawals, plaintext OTPs/AI private keys, default Hardhat keys, and dev auth bypasses.

v2 rebuilds the entire stack around **one immutable, crash-safe pipeline**:

```
PaymentIntent (Idempotency-Key)
  -> Policy & Risk Gate
  -> Double-Entry Ledger Hold (BigInt atomic units, SELECT FOR UPDATE)
  -> Transactional Outbox (written in SAME DB tx as Journal)
  -> Async Settlement Worker (FOR UPDATE SKIP LOCKED)
       |-- FiatRailProvider (SandboxRailProvider HMAC Webhooks | RazorpayXProvider)
       +-- BundlerClient (Pimlico/Alchemy Bundler | Nonce-Locked ManagedRelayerFallback)
  -> Solvency Reconciler & Event Indexer
  -> Postgres LISTEN/NOTIFY -> SSE -> UI + Live X-Ray Inspector
```

## Layer 1: Smart Contracts (`smart-contracts/`, Solidity `0.8.24`, Cancun EVM, OZ v5, AA v0.7)

1. **`InvisibleAccount.sol` & `InvisibleAccountFactory.sol`**:
   - Deterministic `CREATE2` (`keccak256(abi.encode(owner, userSalt))`) with `predictAddress()` helper avoiding ethers v6 `getAddress()` collision.
   - Unified human wallet + AI Agent **scoped session keys** decoding ERC-20 `transfer`/`approve` calldata on-chain across **both** `execute()` and `executeBatch()` to enforce `maxPerTxUsdc`, rolling 24h `dailyCapUsdc`, `allowedTarget`, `allowedSelector`, and `validUntil`.
2. **`SponsorPaymaster.sol`**:
   - ChainId & contract-bound signature verification (`validUntil`, `validAfter`, `maxCostWei`, `gasTier`, `intentIdHash`).
   - `Pausable` kill switch (`pauser` or `owner`) + emits `UserOpSponsored` telemetry from `_postOp`.
3. **`SettlementVault.sol`**:
   - `AccessControl` (`DEFAULT_ADMIN_ROLE`, `SETTLEMENT_ROLE`, `PAUSER_ROLE`), `ReentrancyGuard`, `Pausable`, `SafeERC20`.
   - Rolling 24h `dailyOutflowLimit` circuit breaker and `processedDispensations[intentId]` replay defense.
   - Provably solvent `refundWithdrawal()`: executes **only** if `receiveWithdrawal(intentId, recipient, amount)` previously recorded that exact deposit. Zero `mint()` dependency in off-ramp.
4. **`InvoiceEscrow.sol`**:
   - Supports direct wallet funding and `VAULT_ROLE` auto-funded escrow.
   - Capped fee ceiling (`MAX_FEE_BPS = 500`, default `100` bps = 1%), dispute lock, permissionless `autoReleaseAt` deadline release, and reentrancy-safe pull claims (`claim()` / `claimFor()`).
5. **`CredentialRegistry.sol`**:
   - ERC-721 + ERC-5192 Soulbound (`locked()` returns `true`, transfers revert).
   - EIP-712 replay-protected `mintWithPermit()` (`nonce` + `deadline` + domain separator) + issuer `revoke()`.
6. **`TestUSDC.sol`**:
   - Clean 6-decimal ERC-20 + ERC-2612 `permit` for frictionless Sepolia demos (`FAUCET_MAX_AMOUNT = 1,000 tUSDC`, 1h cooldown).

## Layer 2: Database & Immutable Double-Entry Ledger (`backend/prisma/schema.prisma`)

- PostgreSQL 16 canonical schema.
- All monetary values stored as atomic `BigInt` (`1 USDC = 1_000_000`, `1 INR = 100 paisa`).
- Every write goes through `LedgerService.postJournal()` validating `SUM(DEBIT) === SUM(CREDIT)` per currency, acquiring deadlock-free ascending row locks (`FOR UPDATE`), blocking negative user liability balances, and guaranteeing idempotency via `UNIQUE(idempotencyKey)`.
- Sensitive key material (`walletOwnerKeyEnc`, `sessionKeyEnc`) encrypted via AES-256-GCM; OTPs stored strictly as HMAC-SHA256 peppered digests; zero hardcoded bypasses.

## Layer 3: Pluggable Payment Rails, Worker & Security (`backend/src/`)

- **`FiatRailProvider`**: Swappable port implemented by `SandboxRailProvider` (generates valid `upi://pay` QR SVG and fires real HMAC-SHA256-signed HTTP POST webhooks via `OutboxWorker`, with chaos modes `NORMAL`, `SLOW`, `DUPLICATE_WEBHOOK`, `NAME_MISMATCH`, `PAYOUT_FAIL`) and `RazorpayXProvider` (production adapter verifying `x-razorpay-signature`).
- **`WebhookReceipt`**: `UNIQUE(provider, externalEventId)` prevents double-crediting on webhook replays.
- **`OutboxWorker` & `SolvencyReconciler`**: Claim rows safely via `FOR UPDATE SKIP LOCKED`, exponential backoff -> `DEAD_LETTER` -> `OpsException`, plus continuous on-chain Reserve Ratio verification (`vault + escrow >= user liabilities`).
- **`AuthService`**: Argon2id password hashing, SHA-256 peppered OTPs (max 5 attempts), 15m JWT access tokens + rotating `HttpOnly` refresh cookies, plus isolated ephemeral **One-Click Founder Sandbox** workspaces.
- **`EventHub`**: Postgres `LISTEN/NOTIFY` broadcasting real-time SSE events across API and Worker replicas.

## Layer 4: Frontend Dual-Lens Fintech UI (`frontend/src/`)

- Next.js 14 App Router with strict TypeScript & ESLint enforcement (`ignoreDuringBuilds: false`, `ignoreBuildErrors: false`).
- Clean obsidian fintech UI (`/`, `/auth`, `/home`, `/invoices`, `/pay/[slug]`, `/agents`, `/credentials`, `/verify/[tokenId]`, `/ops`) hiding Web3 jargon by default.
- Persistent **`XRayDrawer`** inspecting live Pipeline Waterfall, Balanced Double-Entry Journal Diff, HMAC Webhook Receipts, and ERC-4337 `UserOperation` + Sepolia Etherscan proof (`User Paid: ₹0.00`).
