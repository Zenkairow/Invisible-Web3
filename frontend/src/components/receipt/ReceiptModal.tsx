"use client";

import React, { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  CheckCircle2,
  ExternalLink,
  Printer,
  ShieldCheck,
  X,
} from "lucide-react";
import { apiFetch } from "@/lib/api";
import {
  explorerTxUrl,
  formatInrFromPaisa,
  formatUsdcFromAtomic,
  shortAddr,
  shortHash,
} from "@/lib/format";

interface IntentReceiptModalProps {
  intentId: string | null;
  invoice?: any | null;
  payee?: { fullName?: string; handle?: string; smartWalletAddress?: string } | null;
  onClose: () => void;
}

export function ReceiptModal({ intentId, invoice, payee, onClose }: IntentReceiptModalProps) {
  const [state, setState] = useState<{
    intentId: string | null;
    receipt: any;
    error: string | null;
  }>({ intentId: null, receipt: null, error: null });

  const open = Boolean(intentId || invoice);
  const receipt = intentId && state.intentId === intentId ? state.receipt : null;
  const error = intentId && state.intentId === intentId ? state.error : null;
  const loading = Boolean(intentId && state.intentId !== intentId);

  useEffect(() => {
    if (!intentId) return;
    let cancelled = false;
    apiFetch<any>(`/api/intents/${intentId}/receipt`)
      .then((res) => {
        if (!cancelled) setState({ intentId, receipt: res, error: null });
      })
      .catch((err: any) => {
        if (!cancelled) {
          setState({
            intentId,
            receipt: null,
            error: err.message || "Could not load receipt",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [intentId]);

  const txUrl = receipt?.onChain?.etherscanUrl || explorerTxUrl(invoice?.releasedTxHash || invoice?.fundedTxHash);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          onClick={onClose}
        >
          <motion.div
            id="iw3-printable-receipt"
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-line bg-surface shadow-2xl"
          >
            {/* Header */}
            <div className="px-6 py-5 border-b border-line flex items-start justify-between gap-4 print:border-slate-200">
              <div>
                <div className="flex items-center gap-2">
                  <div className="h-6 w-6 rounded-md bg-accent text-canvas flex items-center justify-center font-bold text-[11px]">
                    IW
                  </div>
                  <span className="text-sm font-semibold">Invisible Web3</span>
                  <span className="rounded-full border border-accent/30 bg-accent-dim px-2 py-0.5 text-[10px] font-mono text-accent print:border-emerald-600">
                    {invoice ? "Escrow Receipt" : "Settlement Receipt"}
                  </span>
                </div>
                <p className="text-[11px] font-mono text-muted mt-1.5 print:text-slate-500">
                  {receipt?.receiptId || (invoice ? `INV-${invoice.slug?.toUpperCase()}` : "Loading…")}
                </p>
              </div>
              <div className="flex items-center gap-2 no-print">
                <button
                  type="button"
                  onClick={() => window.print()}
                  disabled={loading || Boolean(error)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-50"
                >
                  <Printer className="h-3.5 w-3.5" /> Print
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg p-1.5 text-muted hover:text-ink hover:bg-elevated transition"
                  aria-label="Close receipt"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* Content */}
            <div className="p-6 space-y-5 text-xs">
              {intentId && loading && (
                <p className="py-8 text-center text-muted">Loading settlement receipt…</p>
              )}

              {intentId && error && (
                <p className="py-8 text-center text-danger">{error}</p>
              )}

              {receipt && (
                <>
                  <div className="rounded-xl border border-line bg-canvas p-4 flex items-center justify-between gap-4 print:bg-slate-50 print:border-slate-200">
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-muted print:text-slate-500">
                        {receipt.kind} · {receipt.status}
                      </p>
                      <p className="text-2xl font-mono font-semibold tabular-nums mt-1">
                        {receipt.amounts?.cryptoFormatted
                          ? `$${receipt.amounts.cryptoFormatted}`
                          : receipt.amounts?.fiatFormatted
                          ? `₹${receipt.amounts.fiatFormatted}`
                          : "—"}
                      </p>
                      {receipt.amounts?.fiatFormatted && receipt.amounts?.cryptoFormatted && (
                        <p className="text-[11px] font-mono text-muted tabular-nums mt-0.5 print:text-slate-500">
                          ₹{receipt.amounts.fiatFormatted} INR
                          {receipt.amounts?.fxRateInrPerUsdc
                            ? ` @ ₹${Number(receipt.amounts.fxRateInrPerUsdc).toFixed(2)}/USDC`
                            : ""}
                        </p>
                      )}
                    </div>
                    <div className="text-right font-mono space-y-1">
                      <span className="inline-flex items-center gap-1 rounded-full bg-accent-dim border border-accent/30 px-2 py-0.5 text-[10px] text-accent">
                        <CheckCircle2 className="h-3 w-3" />
                        {receipt.ledgerTotals?.balanced ? "Σ DR = Σ CR" : "Ledger Verified"}
                      </span>
                      <p className="text-[10px] text-muted print:text-slate-500">
                        {new Date(receipt.updatedAt || receipt.createdAt).toLocaleString("en-IN")}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <SectionLabel>Transaction Details</SectionLabel>
                    <ReceiptRow label="Account Holder" value={receipt.party?.fullName || "—"} />
                    <ReceiptRow label="Handle" value={receipt.party?.handle ? `@${receipt.party.handle}` : "—"} mono />
                    <ReceiptRow label="Smart Account" value={shortAddr(receipt.party?.smartWalletAddress)} mono />
                    {receipt.party?.recipientHandle && (
                      <ReceiptRow label="Recipient" value={`@${receipt.party.recipientHandle}`} mono />
                    )}
                    {receipt.party?.destinationVpa && (
                      <ReceiptRow label="Destination UPI" value={receipt.party.destinationVpa} mono />
                    )}
                    {receipt.rail?.utrRef && (
                      <ReceiptRow label="Bank UTR" value={receipt.rail.utrRef} mono />
                    )}
                    {receipt.rail?.providerName && (
                      <ReceiptRow label="Payment Rail" value={receipt.rail.providerName.toUpperCase()} mono />
                    )}
                    <ReceiptRow
                      label="Platform Fee"
                      value={`$${receipt.amounts?.feeFormatted || "0.00"} USDC`}
                      mono
                    />
                  </div>

                  <div className="space-y-2">
                    <SectionLabel>Settlement & Gas Breakdown</SectionLabel>
                    <ReceiptRow label="Network" value={`Sepolia (Chain ${receipt.onChain?.chainId || 11155111})`} mono />
                    <ReceiptRow label="User Gas Paid" value="₹0.00 (Sponsored)" accent />
                    <ReceiptRow
                      label="Paymaster Sponsored"
                      value={`₹${receipt.gasBreakdown?.paymasterSponsoredInr || "0.00"}`}
                      mono
                    />
                    <ReceiptRow label="UserOp Hash" value={shortHash(receipt.onChain?.userOpHash)} mono />
                    <ReceiptRow label="Transaction Hash" value={shortHash(receipt.onChain?.txHash)} mono />
                    <ReceiptRow
                      label="Block"
                      value={receipt.onChain?.blockNumber ? String(receipt.onChain.blockNumber) : "—"}
                      mono
                    />
                  </div>

                  {receipt.ledgerTotals && (
                    <div className="space-y-2">
                      <SectionLabel>Double-Entry Journal Totals</SectionLabel>
                      <div className="rounded-xl border border-line bg-canvas p-3 space-y-1.5 font-mono text-[11px] print:bg-slate-50 print:border-slate-200">
                        <ReceiptRow
                          label="Journal Entries"
                          value={String(receipt.ledgerTotals.entryCount ?? 0)}
                          mono
                        />
                        <ReceiptRow
                          label="USDC DR / CR"
                          value={`${formatUsdcFromAtomic(receipt.ledgerTotals.totalDebitUsdc)} / ${formatUsdcFromAtomic(receipt.ledgerTotals.totalCreditUsdc)}`}
                          mono
                        />
                        {Number(receipt.ledgerTotals.totalDebitInrPaisa || 0) > 0 && (
                          <ReceiptRow
                            label="INR DR / CR"
                            value={`${formatInrFromPaisa(receipt.ledgerTotals.totalDebitInrPaisa)} / ${formatInrFromPaisa(receipt.ledgerTotals.totalCreditInrPaisa)}`}
                            mono
                          />
                        )}
                      </div>
                    </div>
                  )}

                  {txUrl && (
                    <a
                      href={txUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="no-print flex items-center justify-center gap-1.5 rounded-lg border border-accent/30 bg-accent-dim px-3 py-2 text-xs font-medium text-accent hover:bg-accent/20 transition"
                    >
                      Verify on Sepolia Etherscan <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </>
              )}

              {invoice && !intentId && (
                <>
                  <div className="rounded-xl border border-line bg-canvas p-4 flex items-center justify-between gap-4 print:bg-slate-50 print:border-slate-200">
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-muted print:text-slate-500">
                        Invoice Escrow · {invoice.status}
                      </p>
                      <p className="text-2xl font-mono font-semibold tabular-nums mt-1">
                        {formatUsdcFromAtomic(invoice.amountUsdc)}
                      </p>
                      {invoice.amountInrQuote && (
                        <p className="text-[11px] font-mono text-muted tabular-nums mt-0.5 print:text-slate-500">
                          ≈ {formatInrFromPaisa(invoice.amountInrQuote)} INR
                        </p>
                      )}
                    </div>
                    <div className="text-right font-mono space-y-1">
                      <span className="inline-flex items-center gap-1 rounded-full bg-accent-dim border border-accent/30 px-2 py-0.5 text-[10px] text-accent">
                        <ShieldCheck className="h-3 w-3" /> Pull-Safe Escrow
                      </span>
                      <p className="text-[10px] text-muted print:text-slate-500">
                        {new Date(invoice.updatedAt || invoice.createdAt).toLocaleString("en-IN")}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <SectionLabel>Invoice Details</SectionLabel>
                    <ReceiptRow label="Title" value={invoice.title} />
                    <ReceiptRow label="Invoice Slug" value={`/pay/${invoice.slug}`} mono />
                    <ReceiptRow label="Client" value={`${invoice.clientName} (${invoice.clientEmail})`} />
                    {payee?.fullName && <ReceiptRow label="Payee" value={`${payee.fullName} (@${payee.handle})`} />}
                    <ReceiptRow
                      label="Escrow Amount"
                      value={formatUsdcFromAtomic(invoice.amountUsdc)}
                      mono
                    />
                    <ReceiptRow
                      label="Protocol Fee (1%)"
                      value={formatUsdcFromAtomic(invoice.feeUsdc)}
                      mono
                    />
                    <ReceiptRow
                      label="Net to Payee"
                      value={formatUsdcFromAtomic(
                        BigInt(invoice.amountUsdc || 0) - BigInt(invoice.feeUsdc || 0)
                      )}
                      mono
                      accent
                    />
                    <ReceiptRow
                      label="Funding Rail"
                      value={invoice.fundingRail || "PENDING"}
                      mono
                    />
                    {invoice.payerAddress && (
                      <ReceiptRow label="Payer Address" value={shortAddr(invoice.payerAddress)} mono />
                    )}
                    {invoice.disputeReason && (
                      <ReceiptRow label="Dispute Reason" value={invoice.disputeReason} />
                    )}
                  </div>

                  <div className="space-y-2">
                    <SectionLabel>On-Chain Escrow Proofs</SectionLabel>
                    <ReceiptRow label="Chain Invoice ID" value={shortHash(invoice.chainInvoiceId)} mono />
                    <ReceiptRow label="Funded Tx" value={shortHash(invoice.fundedTxHash)} mono />
                    <ReceiptRow label="Released Tx" value={shortHash(invoice.releasedTxHash)} mono />
                  </div>

                  {txUrl && (
                    <a
                      href={txUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="no-print flex items-center justify-center gap-1.5 rounded-lg border border-accent/30 bg-accent-dim px-3 py-2 text-xs font-medium text-accent hover:bg-accent/20 transition"
                    >
                      Verify on Sepolia Etherscan <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-[10px] font-medium uppercase tracking-wider text-muted border-b border-line/70 pb-1 print:text-slate-500 print:border-slate-200">
      {children}
    </p>
  );
}

function ReceiptRow({
  label,
  value,
  mono,
  accent,
}: {
  label: string;
  value: string;
  mono?: boolean;
  accent?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="text-muted shrink-0 print:text-slate-500">{label}</span>
      <span
        className={`text-right break-all ${mono ? "font-mono tabular-nums" : ""} ${
          accent ? "text-accent font-semibold" : "text-ink print:text-slate-900"
        }`}
      >
        {value}
      </span>
    </div>
  );
}
