# Invisible Web3 v2 — Programmable Payments OS

> **UPI-simple global payments, automated webhook settlements, dual-rail milestone escrows, and bounded AI spending — powered silently by ERC-4337 v0.7 Account Abstraction on Ethereum Sepolia.**

[![CI](https://img.shields.io/badge/CI-Hardhat%20%7C%20Vitest%20%7C%20Next.js-10B981?style=flat-square)](.github/workflows/ci.yml)
[![Solidity](https://img.shields.io/badge/Solidity-0.8.24%20(Cancun)-363636?style=flat-square&logo=solidity)](smart-contracts/)
[![ERC-4337](https://img.shields.io/badge/ERC--4337-EntryPoint%20v0.7-10B981?style=flat-square)](smart-contracts/contracts/aa/)
[![PostgreSQL](https://img.shields.io/badge/Ledger-PostgreSQL%20Double--Entry-336791?style=flat-square&logo=postgresql)](backend/prisma/schema.prisma)
[![Next.js](https://img.shields.io/badge/Frontend-Next.js%2016.5.3-000000?style=flat-square&logo=next.js)](frontend/)
[![Tests](https://img.shields.io/badge/Tests-32%20Hardhat%20%7C%2069%20Vitest-10B981?style=flat-square)](.github/workflows/ci.yml)
[![Security](https://img.shields.io/badge/Prod%20Audit-0%20High%2FCrit-10B981?style=flat-square)](docs/technical_dossier.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE)

---

## Why v2 Exists

v1 proved that non-crypto users could transact on-chain without seed phrases or gas tokens — but relied on manual admin UTR approvals, a single-entry SQLite `Float` ledger, and prototype dev shortcuts.

**v2 re-architects the entire platform into a founder-ready Programmable Payments OS** where **zero humans approve happy-path transactions**:

- **Zero-Human Automated Fiat Rails:** Pluggable `FiatRailProvider` (`SandboxRailProvider` emits **real HMAC-SHA256-signed HTTP webhooks** with realistic clearing latency & chaos modes; `RazorpayXProvider` is ready for live credentials).
- **Immutable Double-Entry Ledger:** PostgreSQL `BigInt` atomic units (`1 USDC = 1_000_000`, `1 INR = 100 paisa`), `SUM(DR) === SUM(CR)` invariant, deadlock-free `SELECT FOR UPDATE` locking.
- **Crash-Safe Settlement & Compensating Sagas:** Transactional `OutboxEvent` queue (`FOR UPDATE SKIP LOCKED`), idempotent webhook deduplication, exponential retries, and automatic on-chain `refundWithdrawal()` sagas on bank payout failures.
- **Dual-Lens Founder UX ("X-Ray Mode"):** Clean Web2 fintech interface by default (zero crypto jargon) paired with a live slide-over **X-Ray Inspector** showing the pipeline waterfall, double-entry journal diff, HMAC webhook proofs, ERC-4337 `UserOperation`, **`User Paid: ₹0.00`**, and Sepolia Etherscan links.
- **Hardened Security Posture:** Zero dev OTP/password bypasses, `Argon2id` + peppered hashed OTPs, rotating `HttpOnly` refresh cookies, AES-256-GCM encrypted key storage, and banned leaked Hardhat default keys.

---

## Architecture

```mermaid
flowchart LR
    UI["Next.js 16 (Turbopack) UI\n+ Live X-Ray Drawer"] --> API["Express + Zod v4 API\n(Idempotency · Auth · SSE)"]
    API --> DB[("PostgreSQL 16\nDouble-Entry Ledger\n+ Outbox Queue")]
    PSP["Sandbox PSP Simulator\n(or RazorpayX)"] -- "HMAC-SHA256 Webhooks" --> API
    W["Async Outbox Worker\n(SKIP LOCKED · Sagas)"] --> DB
    W --> AA["Bundler / EntryPoint v0.7\nSponsorPaymaster\nInvisibleAccount"]
    AA --> Core["SettlementVault\nInvoiceEscrow\nCredentialRegistry"]
    Core --> Reconciler["ChainEventIndexer &\nSolvencyReconciler"]
    Reconciler --> DB
```

---

## Monorepo Layout

```
├── smart-contracts/   # Solidity 0.8.24, OZ v5, ERC-4337 v0.7, 32 Hardhat tests, preflight, smoke, gas & ABI export
├── backend/           # Express + Zod v4 API, HealthService, FxPriceService, CSV exports, ChainEventIndexer, 69 Vitest tests
├── frontend/          # Next.js 16.5.3 (Turbopack) + ESLint 9 flat config + /profile + /ops readiness & CSV + X-Ray drawer
├── docs/              # Technical dossier, chronological project log & roadmap
├── docker-compose.yml # Local PostgreSQL 16 + optional full-stack containers
└── .github/workflows/ # CI (Hardhat + Vitest + Next.js strict build + secret-leak guard)
```

---

## Quick Start (Local Development)

Local workspace path: `C:\Users\ayush\OneDrive\Desktop\Invisible-Web3`

### 1. Start PostgreSQL
```bash
docker compose up -d postgres
```

### 2. Smart Contracts (Compile, Test & Export ABIs)
```bash
cd smart-contracts
npm install
npx hardhat compile
npx hardhat test        # 32/32 passing (core + adversarial + transferFrom cap)
npx tsc --noEmit        # 0 errors across contracts/scripts/test/typechain-types
npm run export:abis     # writes public ABIs to backend & frontend
npm run preflight:sepolia # checks RPC, non-Hardhat key, balance & checksums
npm run smoke:sepolia     # post-deploy live bytecode, role & ERC-5192 verifier
npm run measure:gas       # prints local Hardhat gas benchmark table
```

### 3. Backend (API + Embedded Settlement Worker)
```bash
cd backend
cp .env.example .env
# Generate fresh secrets (JWT_ACCESS_SECRET, OTP_PEPPER, SESSION_KEY_ENCRYPTION_KEY, WEBHOOK_HMAC_SECRET)
npm install
npx prisma db push
npm run db:seed
npm run gen:env           # prints 4 fresh 32-byte random secrets to stdout only
npm test                # 69/69 passing across 8 suites (vitest 5, offline harness)
npm run preflight       # validates env, banned keys, DB & Sepolia RPC
npm run dev
```

### 4. Frontend
```bash
cd frontend
cp .env.example .env.local
npm install
npm run dev
```
Open `http://localhost:3000` and click **Try Instant Founder Demo** — zero signup wait!

---

## Measured Contract Gas Usage (Hardhat Cancun, solc `0.8.24`, `viaIR`)

| Operation | Gas Used | Notes |
| --- | ---: | --- |
| `InvisibleAccountFactory.createAccount` | 188,173 | ERC1967Proxy CREATE2 deploy |
| `SettlementVault.dispenseDeposit` | 135,995 | 200 USDC net + 1 USDC fee |
| `EntryPoint.handleOps (sponsored ERC-20)` | 237,609 | tx receipt (`actualGasUsed=275,329`) |
| `SettlementVault.receiveWithdrawal` | 89,538 | 40 USDC pull + intake record |
| `SettlementVault.refundWithdrawal` | 73,963 | 40 USDC compensating refund |
| `InvoiceEscrow.fundInvoiceFromVault` | 250,389 | vault quota + approve + escrow create |
| `InvoiceEscrow.releaseInvoice` | 114,270 | auto-release post-deadline |
| `InvoiceEscrow.claim` | 46,354 | pull-payment payout (990 USDC) |
| `CredentialRegistry.mintWithPermit` | 184,003 | ERC-5192 soulbound + EIP-712 |

---

## 3-Step Cloud Launch Checklist (Sepolia + Railway + Vercel)

1. **Generate fresh production secrets (`backend/`):**
   ```bash
   cd backend
   npm run gen:env
   ```
   Copy the 4 random 32-byte hex values (`JWT_ACCESS_SECRET`, `OTP_PEPPER`, `SESSION_KEY_ENCRYPTION_KEY`, `WEBHOOK_HMAC_SECRET`) into Railway env (never commit `.env`).
2. **Deploy, export ABIs, verify & smoke-test on Ethereum Sepolia (`smart-contracts/`):**
   Configure `smart-contracts/.env` (with `DEPLOYER_PRIVATE_KEY` >= 0.1 SepoliaETH, optional role addresses, `SEPOLIA_RPC_URL`, `ETHERSCAN_API_KEY`) and run:
   ```bash
   npm run preflight:sepolia
   npm run deploy:sepolia
   npm run export:abis
   npm run verify:sepolia
   npm run smoke:sepolia
   ```
   Deployment manifest writes to `smart-contracts/deployments/sepolia.json`, and `export:abis` syncs public ABIs + addresses to `backend/src/modules/aa/generated-abis.json` and `frontend/src/lib/contracts.json`.
3. **Deploy Railway + Vercel:**
   - **Railway (`backend/`):** Uses `backend/Dockerfile` + `backend/railway.toml`; attach PostgreSQL, paste env vars from `backend/.env.example` + deployed addresses (`COOKIE_SAME_SITE=none`, `DEFAULT_INR_PER_ETH=250000`), run `npm run preflight`, Prisma migrations, and `db:seed`. Verify `GET /readyz` returns HTTP `200`.
   - **Vercel (`frontend/`):** Set `NEXT_PUBLIC_API_URL` to your Railway HTTPS origin.

---

## Founder Demo Walkthrough (3 Minutes)

1. Click **Try Instant Founder Demo** on `/` → provisions an isolated sandbox workspace with sample INR/USDC history, an open client invoice, an active AI Agent session key, and an ERC-5192 badge.
2. Open **Add Money** → pick **Duplicate Webhook Replay** → tap **Simulate UPI App Pay** → toggle **X-Ray** to watch HMAC verification, duplicate replay rejection, balanced `Σ DR = Σ CR` ledger diff, and sponsored settlement (`User Paid: ₹0.00`).
3. Open **Invoices → Checkout** (`/pay/[slug]`) for the public Stripe-grade escrow checkout portal featuring live scoped SSE (`/api/public/invoices/:slug/events`), unauthenticated sandbox UPI simulation (`POST /api/public/invoices/:slug/simulate-pay`), and direct MetaMask / EIP-1193 Sepolia USDC funding (`POST /api/public/invoices/:slug/record-wallet-fund`), plus **Deliver / Dispute / Refund** escrow actions and printable receipts.
4. Open **Withdraw** → select **Bank Payout Rejected → Auto-Refund Saga** → watch funds lock, fail cleanly, and **auto-refund** while `/ops` logs the event and **Proof of Solvency stays ≥ 100.00%**.
5. Open **AI Agents** → run an allowed `$8` spend (succeeds gaslessly), then click **Test Over-Limit Attack ($50)** (blocked by session-key cap; `transfer`/`approve`/`transferFrom` all decoded on-chain).
6. Open **Profile** (`/profile`) to manage `fullName` / saved payout `upiVpa` and inspect your counterfactual ERC-4337 smart account, or open **Ops** (`/ops`) for the **Launch Readiness Checklist** (`GET /api/ops/preflight`), **Run Solvency Check** (`POST /api/ops/reconcile`), `Live FX / Fallback FX` status, and formula-safe **Audit / Ledger CSV** exports.

---

## License
MIT © 2026 Ayush Patil
