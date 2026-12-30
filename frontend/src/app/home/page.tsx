"use client";

import React, { useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Code2,
  QrCode,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import {
  formatInrFromPaisa,
  formatUsdcFromAtomic,
  relativeTime,
} from "@/lib/format";
import { StatusPill } from "@/components/ui/StatusPill";

type ActionModal = null | "add" | "send" | "withdraw";

export default function HomePage() {
  const { overview, user, refreshOverview, openXRay } = useAuth();
  const [modal, setModal] = useState<ActionModal>(null);
  const [showUsd, setShowUsd] = useState(false);

  // Add money state
  const [addAmountInr, setAddAmountInr] = useState("2500");
  const [addChaos, setAddChaos] = useState("NORMAL");
  const [pendingQr, setPendingQr] = useState<{ intentId: string; qrSvg: string; upiUri: string } | null>(null);

  // Send state
  const [recipient, setRecipient] = useState("");
  const [sendAmountUsdc, setSendAmountUsdc] = useState("15");
  const [sendNote, setSendNote] = useState("Dinner split");

  // Withdraw state
  const [wdAmountUsdc, setWdAmountUsdc] = useState("25");
  const [wdVpa, setWdVpa] = useState(user?.upiVpa || "aarav.sharma@okicici");
  const [wdChaos, setWdChaos] = useState("NORMAL");

  const [busy, setBusy] = useState(false);

  const closeModal = () => {
    setModal(null);
    setPendingQr(null);
  };

  const handleCreateOnRamp = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiFetch<any>("/api/intents/onramp", {
        method: "POST",
        idempotent: true,
        body: JSON.stringify({ amountInr: addAmountInr, chaosMode: addChaos }),
      });
      setPendingQr({ intentId: res.intent.id, qrSvg: res.qrSvg, upiUri: res.upiUri });
      openXRay(res.intent.id);
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSimulateUpiPay = async () => {
    if (!pendingQr) return;
    setBusy(true);
    try {
      await apiFetch(`/api/sandbox/intents/${pendingQr.intentId}/simulate-pay`, {
        method: "POST",
        body: JSON.stringify({ chaosMode: addChaos }),
      });
      toast.success("UPI payment triggered — watching automated HMAC webhook settlement…");
      closeModal();
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiFetch<any>("/api/intents/transfer", {
        method: "POST",
        idempotent: true,
        body: JSON.stringify({
          recipient,
          amountUsdc: sendAmountUsdc,
          note: sendNote,
        }),
      });
      toast.success("Sent instantly — ₹0.00 gas!");
      openXRay(res.intent.id);
      closeModal();
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleWithdraw = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiFetch<any>("/api/intents/offramp", {
        method: "POST",
        idempotent: true,
        body: JSON.stringify({
          amountUsdc: wdAmountUsdc,
          destinationVpa: wdVpa,
          chaosMode: wdChaos,
        }),
      });
      toast.success(
        wdChaos === "PAYOUT_FAIL"
          ? "Simulated bank rejection queued — watch auto-refund saga!"
          : "Withdrawal reserved — automated UPI payout in flight!"
      );
      openXRay(res.intent.id);
      closeModal();
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const otherPersona = overview?.personas?.find((p) => p.id !== user?.id);

  return (
    <AppShell>
      <div className="space-y-6">
        {/* Hero Balance Card */}
        <section className="rounded-2xl border border-line bg-surface p-6 md:p-8 flex flex-col md:flex-row md:items-end justify-between gap-6">
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-xs text-muted">
              <span>Available Balance</span>
              <button
                onClick={() => setShowUsd((v) => !v)}
                className="rounded border border-line px-1.5 py-0.5 text-[10px] font-mono hover:border-accent/50 hover:text-ink transition"
              >
                {showUsd ? "Show ₹ INR" : "Show $ USDC"}
              </button>
            </div>
            <p className="text-4xl md:text-5xl font-mono font-semibold tracking-tight tabular-nums">
              {showUsd
                ? `$${overview?.balances?.availableUsdcFormatted || "0.00"}`
                : `₹${overview?.balances?.availableInrFormatted || "0.00"}`}
            </p>
            <div className="flex flex-wrap items-center gap-3 text-xs text-muted font-mono">
              <span>
                Backed 1:1 by ${overview?.balances?.availableUsdcFormatted || "0.00"} USDC
              </span>
              {Number(overview?.balances?.pendingUsdc || 0) > 0 && (
                <span className="text-warn">
                  · Pending: {formatUsdcFromAtomic(overview?.balances?.pendingUsdc)}
                </span>
              )}
              {Number(overview?.balances?.withdrawalHoldUsdc || 0) > 0 && (
                <span className="text-sky-300">
                  · In Payout Hold: {formatUsdcFromAtomic(overview?.balances?.withdrawalHoldUsdc)}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-2.5">
            <button
              onClick={() => setModal("add")}
              className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
            >
              <ArrowDownLeft className="h-4 w-4" />
              Add Money
            </button>
            <button
              onClick={() => {
                if (!recipient && otherPersona) setRecipient(otherPersona.handle);
                setModal("send");
              }}
              className="inline-flex items-center gap-2 rounded-xl border border-line bg-elevated px-4 py-2.5 text-sm font-medium hover:border-accent/50 transition"
            >
              <Send className="h-4 w-4" />
              Send
            </button>
            <button
              onClick={() => setModal("withdraw")}
              className="inline-flex items-center gap-2 rounded-xl border border-line bg-elevated px-4 py-2.5 text-sm font-medium hover:border-accent/50 transition"
            >
              <ArrowUpRight className="h-4 w-4" />
              Withdraw
            </button>
          </div>
        </section>

        {/* Live Automated Settlement Feed */}
        <section className="rounded-2xl border border-line bg-surface overflow-hidden">
          <div className="flex items-center justify-between px-6 py-4 border-b border-line">
            <div>
              <h2 className="text-sm font-semibold">Activity & Automated Settlements</h2>
              <p className="text-xs text-muted mt-0.5">
                Click any transaction to inspect its live X-Ray proof (ledger, HMAC webhook & UserOp).
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-dim border border-accent/25 px-2.5 py-1 text-[11px] text-accent">
              <CheckCircle2 className="h-3.5 w-3.5" /> Zero-polling SSE
            </span>
          </div>

          <div className="divide-y divide-line">
            {(!overview?.intents || overview.intents.length === 0) ? (
              <div className="p-10 text-center text-sm text-muted">
                No transactions yet. Click <strong>Add Money</strong> to experience instant
                automated webhook settlement!
              </div>
            ) : (
              overview.intents.map((it: any) => (
                <button
                  key={it.id}
                  onClick={() => openXRay(it.id)}
                  className="w-full px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-elevated/40 transition group"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">
                        {it.kind === "ONRAMP"
                          ? "UPI Deposit (Auto-Settled)"
                          : it.kind === "OFFRAMP"
                          ? `UPI Withdrawal → ${it.destinationVpa || "Bank"}`
                          : it.kind === "P2P_TRANSFER"
                          ? `Instant Transfer ${it.recipientHandle ? `→ @${it.recipientHandle}` : ""}`
                          : it.kind === "INVOICE_FUND"
                          ? "Invoice Escrow Funded"
                          : it.kind === "AGENT_SPEND"
                          ? `AI Agent · ${it.metadata?.vendor || "API Spend"}`
                          : it.kind}
                      </span>
                      <StatusPill status={it.status} />
                    </div>
                    <p className="text-xs text-muted font-mono">
                      {it.utrRef ? `UTR ${it.utrRef} · ` : ""}
                      {relativeTime(it.createdAt)} · Network fee ₹0.00
                    </p>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="text-right">
                      <p className="text-sm font-mono font-semibold tabular-nums">
                        {it.kind === "ONRAMP" ? "+" : "-"}
                        {it.cryptoAmountUsdc
                          ? formatUsdcFromAtomic(it.cryptoAmountUsdc)
                          : formatInrFromPaisa(it.fiatAmountPaisa)}
                      </p>
                      {it.fiatAmountPaisa && (
                        <p className="text-[11px] font-mono text-muted tabular-nums">
                          {formatInrFromPaisa(it.fiatAmountPaisa)}
                        </p>
                      )}
                    </div>
                    <Code2 className="h-4 w-4 text-muted group-hover:text-accent transition" />
                  </div>
                </button>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Action Modals */}
      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">
                {modal === "add"
                  ? "Add Money via UPI"
                  : modal === "send"
                  ? "Send Instantly (₹0 Gas)"
                  : "Withdraw to Bank / UPI"}
              </h3>
              <button onClick={closeModal} className="text-muted hover:text-ink">
                <X className="h-4 w-4" />
              </button>
            </div>

            {modal === "add" && !pendingQr && (
              <form onSubmit={handleCreateOnRamp} className="space-y-4">
                <div>
                  <label className="text-xs text-muted block mb-1">Amount (INR)</label>
                  <input
                    required
                    value={addAmountInr}
                    onChange={(e) => setAddAmountInr(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2.5 text-lg font-mono focus:border-accent focus:outline-none"
                    placeholder="2500"
                  />
                  <div className="flex gap-2 mt-2">
                    {["1000", "2500", "5000", "10000"].map((v) => (
                      <button
                        type="button"
                        key={v}
                        onClick={() => setAddAmountInr(v)}
                        className="rounded-md border border-line bg-elevated px-2.5 py-1 text-xs font-mono hover:border-accent/50"
                      >
                        ₹{v}
                      </button>
                    ))}
                  </div>
                </div>

                {user?.isSandbox && (
                  <div className="rounded-xl border border-line bg-canvas p-3 space-y-1.5">
                    <label className="text-[11px] font-medium text-accent flex items-center gap-1">
                      <Sparkles className="h-3 w-3" /> Founder Chaos Test Mode
                    </label>
                    <select
                      value={addChaos}
                      onChange={(e) => setAddChaos(e.target.value)}
                      className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs focus:outline-none"
                    >
                      <option value="NORMAL">Normal Instant Auto-Settle (~1.2s)</option>
                      <option value="SLOW">Slow Bank Clearing (~4.5s)</option>
                      <option value="DUPLICATE_WEBHOOK">Duplicate Webhook Replay (proves idempotency!)</option>
                      <option value="NAME_MISMATCH">Bank Name Mismatch (routes to /ops queue)</option>
                    </select>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full rounded-xl bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
                >
                  {busy ? "Generating UPI QR…" : "Generate UPI QR"}
                </button>
              </form>
            )}

            {modal === "add" && pendingQr && (
              <div className="space-y-4 text-center">
                <div
                  className="mx-auto w-fit rounded-xl bg-white p-3"
                  dangerouslySetInnerHTML={{ __html: pendingQr.qrSvg }}
                />
                <p className="text-xs text-muted">
                  No human admin needed — paying sends a real HMAC-SHA256 webhook that settles
                  automatically in ~1–2 seconds.
                </p>
                <button
                  onClick={handleSimulateUpiPay}
                  disabled={busy}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
                >
                  <QrCode className="h-4 w-4" />
                  {busy ? "Dispatching webhook…" : "Simulate UPI App Pay"}
                </button>
              </div>
            )}

            {modal === "send" && (
              <form onSubmit={handleSend} className="space-y-4">
                <div>
                  <label className="text-xs text-muted block mb-1">Recipient (@handle or email)</label>
                  <input
                    required
                    value={recipient}
                    onChange={(e) => setRecipient(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono focus:border-accent focus:outline-none"
                    placeholder="elena.iw3"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted block mb-1">Amount (USDC)</label>
                  <input
                    required
                    value={sendAmountUsdc}
                    onChange={(e) => setSendAmountUsdc(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-lg font-mono focus:border-accent focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted block mb-1">Note</label>
                  <input
                    value={sendNote}
                    onChange={(e) => setSendNote(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="w-full rounded-xl bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
                >
                  {busy ? "Sending…" : "Send Gaslessly (₹0.00 fee)"}
                </button>
              </form>
            )}

            {modal === "withdraw" && (
              <form onSubmit={handleWithdraw} className="space-y-4">
                <div>
                  <label className="text-xs text-muted block mb-1">Amount (USDC)</label>
                  <input
                    required
                    value={wdAmountUsdc}
                    onChange={(e) => setWdAmountUsdc(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-lg font-mono focus:border-accent focus:outline-none"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted block mb-1">Destination UPI ID</label>
                  <input
                    required
                    value={wdVpa}
                    onChange={(e) => setWdVpa(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono focus:border-accent focus:outline-none"
                    placeholder="name@okicici"
                  />
                </div>
                {user?.isSandbox && (
                  <div className="rounded-xl border border-line bg-canvas p-3 space-y-1.5">
                    <label className="text-[11px] font-medium text-accent flex items-center gap-1">
                      <Sparkles className="h-3 w-3" /> Saga Chaos Test Mode
                    </label>
                    <select
                      value={wdChaos}
                      onChange={(e) => setWdChaos(e.target.value)}
                      className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs focus:outline-none"
                    >
                      <option value="NORMAL">Normal Auto-Payout (~1.4s)</option>
                      <option value="PAYOUT_FAIL">
                        Bank Payout Rejected → Auto-Refund Saga!
                      </option>
                    </select>
                  </div>
                )}
                <button
                  type="submit"
                  disabled={busy}
                  className="w-full rounded-xl bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
                >
                  {busy ? "Locking USDC…" : "Initiate Automated Payout"}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </AppShell>
  );
}
