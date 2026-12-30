"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Lock,
  Printer,
  QrCode,
  Radio,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import { API_BASE, newIdempotencyKey } from "@/lib/api";
import {
  explorerTxUrl,
  formatInrFromPaisa,
  formatUsdcFromAtomic,
  shortAddr,
} from "@/lib/format";
import {
  connectWallet,
  encodeErc20Approve,
  encodeFundInvoice,
  ensureSepoliaChain,
  formatWalletError,
  getInjectedEthereum,
  isValidAddress,
  isValidBytes32,
  readErc20Allowance,
  waitForWalletReceipt,
} from "@/lib/wallet";
import contractsConfig from "@/lib/contracts.json";
import { StatusPill } from "@/components/ui/StatusPill";
import { ReceiptModal } from "@/components/receipt/ReceiptModal";

type PayMethod = "upi" | "wallet";

export default function PublicInvoicePayPage() {
  const params = useParams<{ slug: string }>();
  const [data, setData] = useState<any>(null);
  const [tab, setTab] = useState<PayMethod>("upi");
  const [qr, setQr] = useState<{ intentId: string; qrSvg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [walletStatus, setWalletStatus] = useState<string | null>(null);
  const [connectedWallet, setConnectedWallet] = useState<string | null>(null);
  const [sseState, setSseState] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [showReceipt, setShowReceipt] = useState(false);

  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/public/invoices/${params.slug}`);
      if (res.ok) setData(await res.json());
    } catch {
      // handled gracefully by SSE reconnect state
    }
  }, [params.slug]);

  // Initial load + public EventSource SSE stream with graceful reconnect (zero polling!)
  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;

    const initTimer = setTimeout(() => {
      void load();
    }, 0);

    const connectSse = () => {
      if (closed) return;
      setSseState(attemptRef.current === 0 ? "connecting" : "reconnecting");
      es = new EventSource(`${API_BASE}/api/public/invoices/${params.slug}/events`);

      es.addEventListener("connected", () => {
        attemptRef.current = 0;
        setSseState("live");
      });

      es.addEventListener("invoice.updated", () => {
        attemptRef.current = 0;
        setSseState("live");
        load();
      });

      es.onopen = () => {
        attemptRef.current = 0;
        setSseState("live");
      };

      es.onerror = () => {
        if (es) {
          es.close();
          es = null;
        }
        if (closed) return;
        setSseState("reconnecting");
        const delay = Math.min(15_000, 1000 * Math.pow(2, attemptRef.current));
        attemptRef.current += 1;
        reconnectTimerRef.current = setTimeout(() => {
          load();
          connectSse();
        }, delay);
      };
    };

    connectSse();

    return () => {
      closed = true;
      clearTimeout(initTimer);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (es) es.close();
    };
  }, [params.slug, load]);

  const startUpiPay = async () => {
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/api/public/invoices/${params.slug}/pay-upi`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": newIdempotencyKey("pubinv"),
        },
        body: JSON.stringify({ chaosMode: "NORMAL" }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setQr({ intentId: json.intent.id, qrSvg: json.qrSvg });
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const simulatePay = async () => {
    if (!qr) return;
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/api/public/invoices/${params.slug}/simulate-pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intentId: qr.intentId, chaosMode: "NORMAL" }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not simulate payment");
      toast.success("UPI payment sent — escrow funding automatically via SSE!");
      setQr(null);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const escrowAddress: string | null =
    contractsConfig.addresses?.invoiceEscrow || data?.escrowContract || null;
  const usdcAddress: string | null =
    contractsConfig.addresses?.usdc || data?.usdcAddress || null;
  const contractsDeployed = isValidAddress(escrowAddress) && isValidAddress(usdcAddress);
  const injectedWallet = typeof window !== "undefined" ? getInjectedEthereum() : null;

  const handleWalletPay = async () => {
    if (!data?.invoice) return;
    const inv = data.invoice;
    const provider = getInjectedEthereum();
    if (!provider) {
      toast.error("No browser wallet detected. Please install MetaMask.");
      return;
    }
    if (!contractsDeployed || !escrowAddress || !usdcAddress) {
      toast.error("Sepolia contract addresses are pending deploy.");
      return;
    }
    if (!isValidBytes32(inv.chainInvoiceId) || !isValidAddress(inv.payeeUser?.smartWalletAddress)) {
      toast.error("Invoice is missing valid on-chain identifiers.");
      return;
    }

    setBusy(true);
    setWalletStatus("Connecting wallet…");
    try {
      const account = await connectWallet(provider);
      setConnectedWallet(account);

      setWalletStatus("Switching to Ethereum Sepolia…");
      await ensureSepoliaChain(provider);

      const amountAtomic = BigInt(inv.amountUsdc);
      const allowance = await readErc20Allowance(provider, usdcAddress, account, escrowAddress);

      if (allowance < amountAtomic) {
        setWalletStatus("Requesting ERC-20 USDC approval…");
        const approveTxHash = (await provider.request({
          method: "eth_sendTransaction",
          params: [
            {
              from: account,
              to: usdcAddress,
              data: encodeErc20Approve(escrowAddress, amountAtomic),
            },
          ],
        })) as string;
        setWalletStatus("Waiting for USDC approval confirmation…");
        await waitForWalletReceipt(provider, approveTxHash);
      }

      const autoReleaseAt = inv.autoReleaseAt
        ? BigInt(Math.max(0, Math.floor(new Date(inv.autoReleaseAt).getTime() / 1000)))
        : BigInt(0);

      setWalletStatus("Submitting InvoiceEscrow.fundInvoice…");
      const fundTxHash = (await provider.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: account,
            to: escrowAddress,
            data: encodeFundInvoice({
              invoiceIdBytes32: inv.chainInvoiceId,
              payee: inv.payeeUser.smartWalletAddress,
              amount: amountAtomic,
              autoReleaseAt,
            }),
          },
        ],
      })) as string;

      setWalletStatus("Confirming escrow funding on Sepolia…");
      await waitForWalletReceipt(provider, fundTxHash);

      setWalletStatus("Recording verified on-chain payment…");
      const recRes = await fetch(
        `${API_BASE}/api/public/invoices/${params.slug}/record-wallet-fund`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ txHash: fundTxHash, payerAddress: account }),
        }
      );
      const recJson = await recRes.json();
      if (!recRes.ok) throw new Error(recJson.error || "Could not record wallet funding");

      toast.success("Invoice funded directly from your wallet!");
      setWalletStatus(null);
      await load();
    } catch (err) {
      toast.error(formatWalletError(err));
      setWalletStatus(null);
    } finally {
      setBusy(false);
    }
  };

  if (!data?.invoice) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center text-muted text-sm">
        Loading escrow checkout…
      </div>
    );
  }

  const inv = data.invoice;
  const txUrl = explorerTxUrl(inv.fundedTxHash || inv.releasedTxHash);

  return (
    <div className="min-h-screen bg-canvas text-ink flex items-center justify-center p-6">
      <div className="max-w-lg w-full rounded-2xl border border-line bg-surface overflow-hidden shadow-2xl">
        <div className="px-6 py-4 border-b border-line bg-elevated/60 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-medium">
            <ShieldCheck className="h-4 w-4 text-accent shrink-0" />
            Protected by Invisible Web3 Escrow
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`hidden sm:inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-mono ${
                sseState === "live"
                  ? "border-accent/30 bg-accent-dim text-accent"
                  : "border-warn/30 bg-warn/10 text-warn"
              }`}
            >
              <Radio className="h-2.5 w-2.5" />
              {sseState === "live" ? "Live" : sseState === "connecting" ? "Syncing" : "Reconnecting"}
            </span>
            <StatusPill status={inv.status} />
          </div>
        </div>

        <div className="p-6 space-y-6">
          <div>
            <p className="text-xs text-muted">Invoice for {inv.clientName}</p>
            <h1 className="text-xl font-semibold mt-1">{inv.title}</h1>
            <p className="text-xs text-muted mt-1 leading-relaxed">{inv.description}</p>
          </div>

          <div className="rounded-xl bg-canvas border border-line p-4 flex items-center justify-between gap-4">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted">Amount Due</p>
              <p className="text-3xl font-mono font-semibold tabular-nums mt-0.5">
                {formatUsdcFromAtomic(inv.amountUsdc)}
              </p>
              {inv.amountInrQuote && (
                <p className="text-xs font-mono text-muted mt-0.5 tabular-nums">
                  INR Equivalent: {formatInrFromPaisa(inv.amountInrQuote)}
                </p>
              )}
            </div>
            <div className="text-right text-[11px] text-muted">
              <p>To</p>
              <p className="font-semibold text-ink">{inv.payeeUser.fullName}</p>
              <p className="font-mono">@{inv.payeeUser.handle}</p>
            </div>
          </div>

          {inv.status === "OPEN" && (
            <div className="space-y-4">
              {/* Checkout rail tabs */}
              <div className="grid grid-cols-2 rounded-xl border border-line bg-canvas p-1 gap-1">
                <button
                  type="button"
                  onClick={() => setTab("upi")}
                  className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition ${
                    tab === "upi"
                      ? "bg-elevated text-ink border border-line"
                      : "text-muted hover:text-ink border border-transparent"
                  }`}
                >
                  <QrCode className="h-3.5 w-3.5 text-accent" />
                  Pay via UPI
                </button>
                <button
                  type="button"
                  onClick={() => setTab("wallet")}
                  className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition ${
                    tab === "wallet"
                      ? "bg-elevated text-ink border border-line"
                      : "text-muted hover:text-ink border border-transparent"
                  }`}
                >
                  <Wallet className="h-3.5 w-3.5 text-accent" />
                  Pay with Wallet
                </button>
              </div>

              {tab === "upi" && !qr && (
                <div className="space-y-2.5">
                  <button
                    onClick={startUpiPay}
                    disabled={busy}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-accent py-3 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                  >
                    <Lock className="h-4 w-4" />
                    {busy ? "Preparing checkout…" : "Pay into Escrow via UPI (Auto-Settled)"}
                  </button>
                  <p className="text-[11px] text-center text-muted">
                    Zero wallet or gas required — HMAC webhook funds escrow automatically.
                  </p>
                </div>
              )}

              {tab === "upi" && qr && (
                <div className="space-y-4 text-center">
                  <div
                    className="mx-auto w-fit rounded-xl bg-white p-3"
                    dangerouslySetInnerHTML={{ __html: qr.qrSvg }}
                  />
                  <button
                    onClick={simulatePay}
                    disabled={busy}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-accent py-3 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                  >
                    <QrCode className="h-4 w-4" />
                    {busy ? "Settling escrow…" : "Simulate Client UPI Pay"}
                  </button>
                </div>
              )}

              {tab === "wallet" && (
                <div className="space-y-3">
                  {!injectedWallet && (
                    <div className="rounded-xl border border-warn/30 bg-warn/10 p-4 space-y-2 text-xs">
                      <div className="flex items-center gap-2 font-semibold text-warn">
                        <AlertCircle className="h-4 w-4 shrink-0" />
                        No EIP-1193 wallet detected
                      </div>
                      <p className="text-muted leading-relaxed">
                        Install MetaMask (or another EIP-1193 browser wallet) to fund this invoice
                        directly with Sepolia USDC, or switch to{" "}
                        <button
                          type="button"
                          onClick={() => setTab("upi")}
                          className="text-accent underline"
                        >
                          Pay via UPI
                        </button>{" "}
                        for zero-wallet checkout.
                      </p>
                      <a
                        href="https://metamask.io/download/"
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-accent hover:underline"
                      >
                        Install MetaMask <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                  )}

                  {!contractsDeployed && (
                    <div className="rounded-xl border border-line bg-canvas p-4 space-y-1.5 text-xs">
                      <div className="flex items-center gap-2 font-medium text-ink">
                        <AlertCircle className="h-4 w-4 text-warn shrink-0" />
                        Sepolia addresses pending deploy
                      </div>
                      <p className="text-muted leading-relaxed">
                        Direct wallet escrow calls require deployed{" "}
                        <span className="font-mono text-ink">USDC</span> and{" "}
                        <span className="font-mono text-ink">InvoiceEscrow</span> addresses in{" "}
                        <span className="font-mono text-ink">contracts.json</span>. Once deployed,
                        this tab executes ERC-20 <span className="font-mono">approve</span> +{" "}
                        <span className="font-mono">fundInvoice</span> automatically.
                      </p>
                    </div>
                  )}

                  {contractsDeployed && (
                    <div className="rounded-xl border border-line bg-canvas p-3.5 space-y-1.5 text-[11px] font-mono text-muted">
                      <div className="flex justify-between">
                        <span>Network</span>
                        <span className="text-ink">Ethereum Sepolia (11155111)</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Escrow Contract</span>
                        <span className="text-ink">{shortAddr(escrowAddress)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>USDC Token</span>
                        <span className="text-ink">{shortAddr(usdcAddress)}</span>
                      </div>
                      {connectedWallet && (
                        <div className="flex justify-between">
                          <span>Connected Wallet</span>
                          <span className="text-accent">{shortAddr(connectedWallet)}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {walletStatus && (
                    <p className="text-[11px] font-mono text-accent text-center">{walletStatus}</p>
                  )}

                  <button
                    type="button"
                    onClick={handleWalletPay}
                    disabled={busy || !injectedWallet || !contractsDeployed}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-accent py-3 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <Wallet className="h-4 w-4" />
                    {busy
                      ? "Processing wallet tx…"
                      : !contractsDeployed
                      ? "Sepolia Addresses Pending Deploy"
                      : "Approve & Fund Escrow (Sepolia USDC)"}
                  </button>
                </div>
              )}
            </div>
          )}

          {inv.status !== "OPEN" && (
            <div className="rounded-xl border border-accent/30 bg-accent-dim p-4 space-y-2.5 text-center">
              <CheckCircle2 className="h-6 w-6 text-accent mx-auto" />
              <p className="text-sm font-semibold">
                {inv.status === "RELEASED"
                  ? "Invoice Settled & Paid Out"
                  : inv.status === "REFUNDED"
                  ? "Escrow Refunded"
                  : inv.status === "DISPUTED"
                  ? "Escrow Frozen Under Dispute Review"
                  : "Funds Locked Safely in InvoiceEscrow.sol"}
              </p>
              {inv.fundingRail && (
                <p className="text-[11px] font-mono text-muted">Rail: {inv.fundingRail}</p>
              )}
              <div className="flex items-center justify-center gap-3 flex-wrap pt-1">
                {txUrl && (
                  <a
                    href={txUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs text-accent hover:underline"
                  >
                    Verify on Sepolia Etherscan <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setShowReceipt(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs hover:border-accent/50 transition"
                >
                  <Printer className="h-3.5 w-3.5" />
                  Printable Receipt
                </button>
              </div>
            </div>
          )}

          <div className="text-center">
            <Link href="/invoices" className="text-xs text-muted hover:text-ink">
              ← Return to Dashboard
            </Link>
          </div>
        </div>
      </div>

      <ReceiptModal
        intentId={null}
        invoice={showReceipt ? inv : null}
        payee={inv.payeeUser}
        onClose={() => setShowReceipt(false)}
      />
    </div>
  );
}
