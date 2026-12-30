# Technical Dossier — Invisible Web3 v2 (Programmable Payments OS)

> **Architecture State:** v2 Phase 23 Complete on branch `feat/v2-redesign` (32/32 Hardhat · 65/65 Vitest · Next.js 15.5.31 · 0 Backend High/Crit Advisories; Ready for Sepolia deployment + Vercel/Railway launch)  
> **Local Workspace Path:** `C:\Users\ayush\OneDrive\Desktop\Invisible-Web3`  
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
   - Unified human wallet + AI Agent **scoped session keys** decoding ERC-20 `transfer`/`approve`/`transferFrom` (3rd-arg amount) calldata on-chain across **both** `execute()` and `executeBatch()` to enforce `maxPerTxUsdc`, rolling 24h `dailyCapUsdc`, `allowedTarget`, `allowedSelector`, and `validUntil`.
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

**Contract Verification, Preflight & ABI Export:** **32/32 Hardhat tests passing** (incl. `transferFrom` session-key cap test) and **0 `tsc --noEmit` errors** across the entire package (`ReentrantToken.sol` renamed `target` -> `escrowTarget`). `npm run preflight:sepolia` (`scripts/preflight-sepolia.ts`) checks RPC connectivity, non-Hardhat `DEPLOYER_PRIVATE_KEY` (>= 0.1 SepoliaETH), EIP-55 role addresses, and `USDC_MODE` without printing secrets. `npm run export:abis` (`scripts/export-abis.ts`) outputs strictly public ABIs and deployment addresses (zero bytecode/keys) to `backend/src/modules/aa/generated-abis.json` and `frontend/src/lib/contracts.json`; `npm run verify:sepolia` (`scripts/verify-sepolia.ts`) verifies all deployed contracts on Etherscan from `deployments/sepolia.json`.

## Layer 2: Database & Immutable Double-Entry Ledger (`backend/prisma/schema.prisma`)

- PostgreSQL 16 canonical schema.
- All monetary values stored as atomic `BigInt` (`1 USDC = 1_000_000`, `1 INR = 100 paisa`).
- Every write goes through `LedgerService.postJournal()` validating `SUM(DEBIT) === SUM(CREDIT)` per currency, acquiring deadlock-free ascending row locks (`FOR UPDATE`), blocking negative user liability balances, and guaranteeing idempotency via `UNIQUE(idempotencyKey)`.
- Sensitive key material (`walletOwnerKeyEnc`, `sessionKeyEnc`) encrypted via AES-256-GCM; OTPs stored strictly as HMAC-SHA256 peppered digests; zero hardcoded bypasses.

## Layer 3: Pluggable Payment Rails, Worker & Security (`backend/src/`)

- **`FiatRailProvider`**: Swappable port implemented by `SandboxRailProvider` (generates valid `upi://pay` QR SVG and fires real HMAC-SHA256-signed HTTP POST webhooks via `OutboxWorker`, with chaos modes `NORMAL`, `SLOW`, `DUPLICATE_WEBHOOK`, `NAME_MISMATCH`, `PAYOUT_FAIL`) and `RazorpayXProvider` (production adapter verifying `x-razorpay-signature`).
- **`WebhookReceipt`**: `UNIQUE(provider, externalEventId)` prevents double-crediting on webhook replays.
- **`OutboxWorker`, `ChainEventIndexer`, `FxPriceService` & `SolvencyReconciler`**: Claim rows safely via `FOR UPDATE SKIP LOCKED` (including queued `AGENT_SPEND` UserOps and dynamic `computeGasInrPaisa(gasPaidWei, inrPerEth)` powered by `FxPriceService`: CoinGecko INR prices cached 5 min with 2.5s timeout and graceful fallback to `DEFAULT_INR_PER_ETH`/`DEFAULT_INR_PER_USDC`, live HTTP disabled in tests unless `forceLive: true`), exponential backoff -> `DEAD_LETTER` -> `OpsException`. `ChainEventIndexer` scans 9 Sepolia contract events in 500-block chunks with 2-block reorg confirmation lag (skipping cleanly when unconfigured) and flags mismatches as `ONCHAIN_DRIFT`, alongside continuous on-chain Reserve Ratio verification (`vault + escrow >= user liabilities`, `paymasterLowEthAlert < 0.05 ETH`).
- **`AuthService` & Profile**: Argon2id password hashing, SHA-256 peppered OTPs (max 5 attempts), 15m JWT access tokens + rotating `HttpOnly` refresh cookies (`COOKIE_SAME_SITE=none` + `secure: true` in production for Vercel <-> Railway cross-origin auth), `GET`/`PATCH /api/profile` (Zod v4-validated `fullName`/`upiVpa`, sanitized response), plus isolated ephemeral **One-Click Founder Sandbox** workspaces (with surgical `POST /api/auth/sandbox/reset` cleaning `OpsException` rows matching `details.workspaceId`, and HTTP `403` cross-workspace switch guard).
- **`EventHub`, Compliance CSV Exports & Public Escrow Checkout APIs**: Postgres `LISTEN/NOTIFY` broadcasting real-time SSE events across API and Worker replicas, including strictly scoped unauthenticated `GET /api/public/invoices/:slug/events` SSE (`invoice.updated` only), `POST /api/public/invoices/:slug/simulate-pay` (rate-limited sandbox client pay trigger), and `POST /api/public/invoices/:slug/record-wallet-fund` (direct EIP-1193 Sepolia wallet funding; RPC receipt verification gated directly on `INVOICE_ESCROW_ADDRESS && SEPOLIA_RPC_URL`). Compliance exports `GET /api/ops/export/audit.csv` and `GET /api/ops/export/ledger.csv` (`requireOpsOrSandboxRead`) apply RFC-4180 quoting and formula-injection neutralization (`=`, `+`, `-`, `@`, `\t`, `\r` prefixed with `'`). Backend upgraded to **`zod@4.6.7`**, **`nodemailer@11.4.1`**, and **`vitest@5.1.2`** (+ `vite@8.4.6`) with **`0` high/critical advisories**, `npm run preflight` readiness script, and **65/65 backend Vitest tests** passing across 7 files (offline in-memory Prisma harness).

## Layer 4: Frontend Dual-Lens Fintech UI (`frontend/src/`)

- Next.js **`15.5.31`** App Router (`eslint-config-next@15.5.31`, `react@18.3.1`, `0` critical / `0` direct `next` high runtime advisories) with strict TypeScript & ESLint enforcement (`ignoreDuringBuilds: false`, `ignoreBuildErrors: false`).
- Clean obsidian fintech UI (12/12 routes: `/`, `/auth`, `/home`, `/profile`, `/invoices`, `/pay/[slug]`, `/agents`, `/credentials`, `/verify/[tokenId]`, `/ops`) hiding Web3 jargon by default — featuring inline 4-step `SettlementTracker`, live FX countdown + `Live FX / Fallback FX` rate chip, `/profile` (`GET`/`PATCH /api/profile` + counterfactual smart account copy/Etherscan link), printable `ReceiptModal` (`GET /api/intents/:id/receipt`), AI agent creation & attack history, invoice `deliver`/`dispute`/`refund` flows, tabbed `/pay/[slug]` public SSE + MetaMask EIP-1193 Sepolia USDC checkout (`src/lib/wallet.ts`), 3 ERC-5192 catalog badges, 1-click Reset Demo, and `/ops` exception resolution, Webhook Receipts inspector (`GET /api/ops/webhooks`), **Export Audit CSV / Ledger CSV** downloads, `Live FX / Fallback FX` pill, and Solvency Trend Bar.
- Persistent **`XRayDrawer`** inspecting live Pipeline Waterfall, Balanced Double-Entry Journal Diff, HMAC Webhook Receipts, and ERC-4337 `UserOperation` + Sepolia Etherscan proof (`User Paid: ₹0.00`).
