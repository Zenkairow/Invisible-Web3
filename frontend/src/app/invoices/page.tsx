"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Check, Copy, ExternalLink, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { formatInrFromPaisa, formatUsdcFromAtomic } from "@/lib/format";
import { StatusPill } from "@/components/ui/StatusPill";

export default function InvoicesPage() {
  const { overview, refreshOverview } = useAuth();
  const [openCreate, setOpenCreate] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    title: "API & Checkout Integration",
    description: "Milestone delivery with automated escrow protection.",
    clientName: "Elena Rostova",
    clientEmail: "elena@acme.ai",
    amountUsdc: "150",
    autoReleaseDays: 7,
  });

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

  const handleRelease = async (id: string) => {
    setBusy(true);
    try {
      await apiFetch(`/api/invoices/${id}/release`, { method: "POST" });
      toast.success("Escrow released — net funds credited to your available balance!");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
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
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Global Invoices & Escrow</h1>
            <p className="text-xs text-muted mt-1">
              Share a Stripe-grade public link. Clients pay via auto-settled UPI or wallet into
              InvoiceEscrow.sol (1% fee, pull-payment safe).
            </p>
          </div>
          <button
            onClick={() => setOpenCreate(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
          >
            <Plus className="h-4 w-4" /> New Invoice
          </button>
        </div>

        <div className="grid gap-4">
          {(!overview?.invoices || overview.invoices.length === 0) ? (
            <div className="rounded-2xl border border-dashed border-line bg-surface p-10 text-center text-sm text-muted">
              No invoices yet. Create one to test the public `/pay/[slug]` checkout portal.
            </div>
          ) : (
            overview.invoices.map((inv: any) => (
              <div
                key={inv.id}
                className="rounded-2xl border border-line bg-surface p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h3 className="text-sm font-semibold">{inv.title}</h3>
                    <StatusPill status={inv.status} />
                  </div>
                  <p className="text-xs text-muted">
                    {inv.clientName} · {inv.clientEmail}
                  </p>
                  <p className="text-[11px] font-mono text-muted">
                    /pay/{inv.slug}
                  </p>
                </div>

                <div className="flex items-center gap-3 flex-wrap">
                  <div className="text-right mr-2">
                    <p className="text-base font-mono font-semibold tabular-nums">
                      {formatUsdcFromAtomic(inv.amountUsdc)}
                    </p>
                    {inv.amountInrQuote && (
                      <p className="text-[11px] font-mono text-muted tabular-nums">
                        ≈ {formatInrFromPaisa(inv.amountInrQuote)}
                      </p>
                    )}
                  </div>
                  <button
                    onClick={() => copyLink(inv.slug, inv.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs hover:border-accent/50 transition"
                  >
                    {copiedId === inv.id ? <Check className="h-3.5 w-3.5 text-accent" /> : <Copy className="h-3.5 w-3.5" />}
                    Copy Link
                  </button>
                  <Link
                    href={`/pay/${inv.slug}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs hover:border-accent/50 transition"
                  >
                    Checkout <ExternalLink className="h-3.5 w-3.5" />
                  </Link>
                  {(inv.status === "FUNDED" || inv.status === "DELIVERED") && (
                    <button
                      onClick={() => handleRelease(inv.id)}
                      disabled={busy}
                      className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-canvas hover:bg-accent-hover transition"
                    >
                      Release Escrow
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {openCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 space-y-4">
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
                className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm"
              />
              <textarea
                required
                rows={2}
                placeholder="Deliverable description"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm"
              />
              <div className="grid grid-cols-2 gap-3">
                <input
                  required
                  placeholder="Client Name"
                  value={form.clientName}
                  onChange={(e) => setForm({ ...form, clientName: e.target.value })}
                  className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm"
                />
                <input
                  required
                  type="email"
                  placeholder="Client Email"
                  value={form.clientEmail}
                  onChange={(e) => setForm({ ...form, clientEmail: e.target.value })}
                  className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <input
                  required
                  placeholder="Amount (USDC)"
                  value={form.amountUsdc}
                  onChange={(e) => setForm({ ...form, amountUsdc: e.target.value })}
                  className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono"
                />
                <input
                  required
                  type="number"
                  min={1}
                  max={60}
                  value={form.autoReleaseDays}
                  onChange={(e) => setForm({ ...form, autoReleaseDays: Number(e.target.value) })}
                  className="rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="w-full rounded-xl bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
              >
                {busy ? "Creating…" : "Create Shareable Invoice"}
              </button>
            </form>
          </div>
        </div>
      )}
    </AppShell>
  );
}
