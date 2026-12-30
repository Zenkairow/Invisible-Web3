"use client";

import React, { useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  PackageCheck,
  Plus,
  Printer,
  RotateCcw,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { formatInrFromPaisa, formatUsdcFromAtomic } from "@/lib/format";
import { StatusPill } from "@/components/ui/StatusPill";
import { ReceiptModal } from "@/components/receipt/ReceiptModal";

export default function InvoicesPage() {
  const { user, overview, refreshOverview } = useAuth();
  const [openCreate, setOpenCreate] = useState(false);
  const [disputeInvoice, setDisputeInvoice] = useState<any | null>(null);
  const [disputeReason, setDisputeReason] = useState(
    "Deliverable scope mismatch — requesting escrow hold pending review."
  );
  const [receiptInvoice, setReceiptInvoice] = useState<any | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    title: "API & Checkout Integration",
    description: "Milestone delivery with automated escrow protection.",
    clientName: "Elena Rostova",
    clientEmail: "elena@acme.ai",
    amountUsdc: "150",
    autoReleaseDays: 7,
  });

  const canRefund = user?.role === "OPS_ADMIN" || Boolean(user?.isSandbox);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await apiFetch("/api/invoices", { method: "POST", body: JSON.stringify(form) });
      toast.success("Invoice created with shareable checkout link");
      setOpenCreate(false);
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeliver = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/invoices/${id}/deliver`, { method: "POST" });
      toast.success("Invoice marked as delivered!");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRelease = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/invoices/${id}/release`, { method: "POST" });
      toast.success("Escrow released — net funds credited to your available balance!");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDisputeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!disputeInvoice) return;
    setBusyId(disputeInvoice.id);
    try {
      await apiFetch(`/api/invoices/${disputeInvoice.id}/dispute`, {
        method: "POST",
        body: JSON.stringify({ reason: disputeReason.trim() }),
      });
      toast.success("Dispute raised — escrow frozen & routed to /ops queue");
      setDisputeInvoice(null);
      setDisputeReason("Deliverable scope mismatch — requesting escrow hold pending review.");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRefund = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/invoices/${id}/refund`, { method: "POST" });
      toast.success("Escrow refunded with balanced journal reversal!");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const copyLink = (slug: string, id: string) => {
    const url = `${window.location.origin}/pay/${slug}`;
    navigator.clipboard.writeText(url);
    setCopiedId(id);
    toast.success("Public checkout link copied!");
    setTimeout(() => setCopiedId(null), 1800);
  };

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Global Invoices & Escrow</h1>
            <p className="text-xs text-muted mt-1">
              Share a Stripe-grade public link. Clients pay via auto-settled UPI or wallet into
              InvoiceEscrow.sol (1% fee, pull-payment safe).
            </p>
          </div>
          <button
            onClick={() => setOpenCreate(true)}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-canvas hover:bg-accent-hover transition shrink-0"
          >
            <Plus className="h-4 w-4" /> New Invoice
          </button>
        </div>

        <div className="grid gap-4">
          {!overview?.invoices || overview.invoices.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-surface p-10 text-center text-sm text-muted">
              No invoices yet. Create one to test the public `/pay/[slug]` checkout portal.
            </div>
          ) : (
            overview.invoices.map((inv: any) => {
              const isBusy = busyId === inv.id;
              const isEscrowed = inv.status === "FUNDED" || inv.status === "DELIVERED";
              const canRaiseDispute = inv.status === "FUNDED" || inv.status === "DELIVERED";
              const canIssueRefund =
                canRefund &&
                (inv.status === "FUNDED" ||
                  inv.status === "DELIVERED" ||
                  inv.status === "DISPUTED");

              return (
                <div
                  key={inv.id}
                  className="rounded-2xl border border-line bg-surface p-5 space-y-4"
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <h3 className="text-sm font-semibold">{inv.title}</h3>
                        <StatusPill status={inv.status} />
                        {inv.fundingRail && (
                          <span className="rounded bg-elevated border border-line px-1.5 py-0.5 text-[10px] font-mono text-muted">
                            {inv.fundingRail}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted">
                        {inv.clientName} · {inv.clientEmail}
                      </p>
                      <p className="text-[11px] font-mono text-muted">/pay/{inv.slug}</p>
                      {inv.disputeReason && (
                        <p className="text-xs text-danger bg-danger/10 border border-danger/25 rounded-lg px-2.5 py-1.5 mt-1.5">
                          Dispute: {inv.disputeReason}
                        </p>
                      )}
                    </div>

                    <div className="text-left lg:text-right shrink-0">
                      <p className="text-lg font-mono font-semibold tabular-nums">
                        {formatUsdcFromAtomic(inv.amountUsdc)}
                      </p>
                      {inv.amountInrQuote && (
                        <p className="text-[11px] font-mono text-muted tabular-nums">
                          ≈ {formatInrFromPaisa(inv.amountInrQuote)}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Action bar */}
                  <div className="flex items-center gap-2 flex-wrap pt-3 border-t border-line/60">
                    <button
                      onClick={() => copyLink(inv.slug, inv.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs hover:border-accent/50 transition"
                    >
                      {copiedId === inv.id ? (
                        <Check className="h-3.5 w-3.5 text-accent" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      Copy Link
                    </button>
                    <Link
                      href={`/pay/${inv.slug}`}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs hover:border-accent/50 transition"
                    >
                      Checkout <ExternalLink className="h-3.5 w-3.5" />
                    </Link>
                    <button
                      type="button"
                      onClick={() => setReceiptInvoice(inv)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs hover:border-accent/50 transition"
                    >
                      <Printer className="h-3.5 w-3.5" />
                      Receipt
                    </button>

                    <div className="flex items-center gap-2 flex-wrap sm:ml-auto">
                      {inv.status === "FUNDED" && (
                        <button
                          onClick={() => handleDeliver(inv.id)}
                          disabled={isBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-warn/40 bg-warn/10 px-3 py-1.5 text-xs font-medium text-warn hover:bg-warn/20 transition disabled:opacity-60"
                        >
                          <PackageCheck className="h-3.5 w-3.5" />
                          Mark Delivered
                        </button>
                      )}
                      {canRaiseDispute && (
                        <button
                          onClick={() => setDisputeInvoice(inv)}
                          disabled={isBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger/10 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/20 transition disabled:opacity-60"
                        >
                          <AlertTriangle className="h-3.5 w-3.5" />
                          Raise Dispute
                        </button>
                      )}
                      {canIssueRefund && (
                        <button
                          onClick={() => handleRefund(inv.id)}
                          disabled={isBusy}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20 transition disabled:opacity-60"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Refund
                        </button>
                      )}
                      {isEscrowed && (
                        <button
                          onClick={() => handleRelease(inv.id)}
                          disabled={isBusy}
                          className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                        >
                          Release Escrow
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Create Invoice Modal */}
      <AnimatePresence>
        {openCreate && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 space-y-4 shadow-2xl"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold">Create Escrow Invoice</h3>
                <button onClick={() => setOpenCreate(false)} className="text-muted hover:text-ink">
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form onSubmit={handleCreate} className="space-y-3">
                <input
                  required
                  placeholder="Invoice Title"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                />
                <textarea
                  required
                  rows={2}
                  placeholder="Deliverable description"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                />
                <div className="grid grid-cols-2 gap-3">
                  <input
                    required
                    placeholder="Client Name"
                    value={form.clientName}
                    onChange={(e) => setForm({ ...form, clientName: e.target.value })}
                    className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  />
                  <input
                    required
                    type="email"
                    placeholder="Client Email"
                    value={form.clientEmail}
                    onChange={(e) => setForm({ ...form, clientEmail: e.target.value })}
                    className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <input
                    required
                    placeholder="Amount (USDC)"
                    value={form.amountUsdc}
                    onChange={(e) => setForm({ ...form, amountUsdc: e.target.value })}
                    className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono tabular-nums focus:border-accent focus:outline-none"
                  />
                  <input
                    required
                    type="number"
                    min={1}
                    max={60}
                    value={form.autoReleaseDays}
                    onChange={(e) => setForm({ ...form, autoReleaseDays: Number(e.target.value) })}
                    className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono tabular-nums focus:border-accent focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="w-full rounded-xl bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                >
                  {busy ? "Creating…" : "Create Shareable Invoice"}
                </button>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Raise Dispute Modal */}
      <AnimatePresence>
        {disputeInvoice && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              className="w-full max-w-md rounded-2xl border border-danger/30 bg-surface p-6 space-y-4 shadow-2xl"
            >
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-danger">Raise Escrow Dispute</h3>
                  <p className="text-[11px] text-muted mt-0.5">
                    Freezes auto-release for {disputeInvoice.title} and routes to /ops.
                  </p>
                </div>
                <button
                  onClick={() => setDisputeInvoice(null)}
                  className="text-muted hover:text-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form onSubmit={handleDisputeSubmit} className="space-y-3">
                <div>
                  <label className="text-xs text-muted block mb-1">Reason for dispute</label>
                  <textarea
                    required
                    minLength={5}
                    maxLength={400}
                    rows={3}
                    value={disputeReason}
                    onChange={(e) => setDisputeReason(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-danger focus:outline-none"
                    placeholder="Describe the discrepancy or delivery issue…"
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setDisputeInvoice(null)}
                    className="rounded-lg border border-line bg-elevated px-3.5 py-2 text-xs text-muted hover:text-ink transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyId === disputeInvoice.id}
                    className="rounded-xl bg-danger px-4 py-2 text-xs font-semibold text-white hover:opacity-90 transition disabled:opacity-60"
                  >
                    {busyId === disputeInvoice.id ? "Freezing…" : "Freeze Escrow & Dispute"}
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Printable Invoice Receipt Modal */}
      <ReceiptModal
        intentId={null}
        invoice={receiptInvoice}
        payee={user}
        onClose={() => setReceiptInvoice(null)}
      />
    </AppShell>
  );
}
