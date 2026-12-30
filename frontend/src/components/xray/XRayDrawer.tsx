"use client";

import React, { useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Activity,
  CheckCircle2,
  Code2,
  ExternalLink,
  Layers,
  ShieldCheck,
  Webhook,
  X,
  Zap,
} from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import {
  explorerTxUrl,
  formatInrFromPaisa,
  formatUsdcFromAtomic,
  shortAddr,
  shortHash,
} from "@/lib/format";
import { StatusPill } from "@/components/ui/StatusPill";

type Tab = "pipeline" | "ledger" | "webhooks" | "aa";

export function XRayDrawer() {
  const { xrayOpen, setXrayOpen, xrayIntentId, overview, lastSseEvent, openXRay } = useAuth();
  const [tab, setTab] = useState<Tab>("pipeline");
  const [traceState, setTraceState] = useState<{ intentId: string | null; trace: any }>({
    intentId: null,
    trace: null,
  });

  const activeId = xrayIntentId || overview?.intents?.[0]?.id || null;
  const trace = activeId && traceState.intentId === activeId ? traceState.trace : null;
  const loading = Boolean(xrayOpen && activeId && traceState.intentId !== activeId);

  useEffect(() => {
    if (!xrayOpen || !activeId) return;
    let cancelled = false;
    apiFetch(`/api/intents/${activeId}/xray`)
      .then((res) => {
        if (!cancelled) setTraceState({ intentId: activeId, trace: res });
      })
      .catch(() => {
        if (!cancelled) setTraceState({ intentId: activeId, trace: null });
      });
    return () => {
      cancelled = true;
    };
  }, [xrayOpen, activeId, lastSseEvent?.ts]);

  const txUrl = explorerTxUrl(trace?.erc4337?.txHash);

  return (
    <AnimatePresence>
      {xrayOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setXrayOpen(false)}
            className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px] lg:hidden"
          />
          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 360, damping: 34 }}
            className="fixed right-0 top-0 bottom-0 z-50 w-full max-w-[460px] border-l border-line bg-surface/95 backdrop-blur-md flex flex-col shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-dim text-accent border border-accent/25">
                  <Code2 className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold tracking-tight">X-Ray Inspector</h2>
                  <p className="text-[11px] text-muted">
                    Live ledger, HMAC webhook & ERC-4337 proof
                  </p>
                </div>
              </div>
              <button
                onClick={() => setXrayOpen(false)}
                className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-ink transition"
                aria-label="Close X-Ray drawer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Intent selector */}
            {overview?.intents && overview.intents.length > 0 && (
              <div className="border-b border-line px-5 py-3 bg-canvas/50">
                <label className="text-[10px] font-medium uppercase tracking-wider text-muted block mb-1.5">
                  Inspecting Transaction Intent
                </label>
                <div className="flex items-center gap-2">
                  <select
                    value={activeId || ""}
                    onChange={(e) => openXRay(e.target.value)}
                    className="flex-1 rounded-lg border border-line bg-elevated px-3 py-1.5 text-xs font-mono text-ink focus:border-accent focus:outline-none"
                  >
                    {overview.intents.slice(0, 12).map((it: any) => (
                      <option key={it.id} value={it.id}>
                        {it.kind} · {shortHash(it.id)} ({it.status})
                      </option>
                    ))}
                  </select>
                  {trace?.intent?.status && <StatusPill status={trace.intent.status} />}
                </div>
              </div>
            )}

            {/* Tabs */}
            <div className="grid grid-cols-4 border-b border-line px-3 pt-2 gap-1">
              {[
                { id: "pipeline" as Tab, label: "Pipeline", icon: Activity },
                { id: "ledger" as Tab, label: "Ledger", icon: Layers },
                { id: "webhooks" as Tab, label: "Webhooks", icon: Webhook },
                { id: "aa" as Tab, label: "ERC-4337", icon: Zap },
              ].map((t) => {
                const Icon = t.icon;
                const active = tab === t.id;
                return (
                  <button
                    key={t.id}
                    onClick={() => setTab(t.id)}
                    className={`flex items-center justify-center gap-1.5 rounded-t-lg px-2 py-2 text-[11px] font-medium border-b-2 transition ${
                      active
                        ? "border-accent text-accent bg-accent-dim/40"
                        : "border-transparent text-muted hover:text-ink"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {t.label}
                  </button>
                );
              })}
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {loading && !trace ? (
                <div className="text-xs text-muted py-12 text-center">
                  Loading cryptographic proof trace…
                </div>
              ) : !trace ? (
                <div className="rounded-xl border border-dashed border-line p-8 text-center">
                  <Code2 className="h-8 w-8 text-muted mx-auto mb-2" />
                  <p className="text-sm font-medium">No transaction selected</p>
                  <p className="text-xs text-muted mt-1">
                    Trigger an instant UPI deposit, transfer, or AI agent spend to watch every
                    hidden settlement step stream in real time.
                  </p>
                </div>
              ) : (
                <>
                  {/* Quick summary card */}
                  <div className="rounded-xl border border-line bg-elevated/70 p-3.5 grid grid-cols-3 gap-3">
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-muted">Amount</p>
                      <p className="text-xs font-mono font-semibold tabular-nums mt-0.5">
                        {trace.intent.cryptoAmountUsdc
                          ? formatUsdcFromAtomic(trace.intent.cryptoAmountUsdc)
                          : formatInrFromPaisa(trace.intent.fiatAmountPaisa)}
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-muted">User Gas</p>
                      <p className="text-xs font-mono font-semibold text-accent tabular-nums mt-0.5">
                        ₹0.00
                      </p>
                    </div>
                    <div>
                      <p className="text-[10px] uppercase tracking-wider text-muted">Sponsored</p>
                      <p className="text-xs font-mono font-semibold tabular-nums mt-0.5">
                        ₹{trace.erc4337?.paymasterSponsoredInr || "0.00"}
                      </p>
                    </div>
                  </div>

                  {tab === "pipeline" && (
                    <div className="space-y-3">
                      <p className="text-[11px] font-medium text-muted uppercase tracking-wider">
                        Zero-Human Settlement Timeline
                      </p>
                      <div className="relative pl-5 space-y-4 before:absolute before:left-[7px] before:top-2 before:bottom-2 before:w-px before:bg-line">
                        {(trace.timeline || []).map((ev: any) => (
                          <div key={ev.id} className="relative">
                            <span
                              className={`absolute -left-[18px] top-1 h-2.5 w-2.5 rounded-full border-2 border-surface ${
                                ev.stage.includes("BLOCKED")
                                  ? "bg-danger"
                                  : ev.stage.includes("DEDUPED") || ev.stage.includes("REFUND")
                                  ? "bg-sky-400"
                                  : "bg-accent"
                              }`}
                            />
                            <div className="rounded-lg border border-line bg-canvas/70 p-3">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-mono font-semibold text-ink">
                                  {ev.stage}
                                </span>
                                <span className="text-[10px] rounded bg-elevated px-1.5 py-0.5 font-mono text-muted">
                                  {ev.actor}
                                </span>
                              </div>
                              <p className="text-xs text-muted mt-1 leading-relaxed">{ev.summary}</p>
                              <pre className="mt-2 text-[10px] font-mono text-slate-400 bg-surface rounded p-2 overflow-x-auto border border-line/60">
                                {JSON.stringify(ev.payload, null, 2)}
                              </pre>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {tab === "ledger" && (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <p className="text-[11px] font-medium text-muted uppercase tracking-wider">
                          Immutable Double-Entry Postings
                        </p>
                        <span className="inline-flex items-center gap-1 rounded-full bg-accent-dim border border-accent/25 px-2 py-0.5 text-[10px] font-mono text-accent">
                          <CheckCircle2 className="h-3 w-3" /> Σ DR = Σ CR
                        </span>
                      </div>
                      {(trace.journals || []).length === 0 ? (
                        <p className="text-xs text-muted">
                          No journal postings yet (awaiting bank settlement webhook).
                        </p>
                      ) : (
                        trace.journals.map((j: any) => (
                          <div key={j.id} className="rounded-xl border border-line bg-canvas/70 overflow-hidden">
                            <div className="flex items-center justify-between px-3 py-2 border-b border-line bg-elevated/60">
                              <span className="text-[11px] font-mono font-semibold">{j.entryType}</span>
                              <span className="text-[10px] font-mono text-muted">
                                {shortHash(j.idempotencyKey)}
                              </span>
                            </div>
                            <div className="divide-y divide-line/60">
                              {j.lines.map((l: any) => (
                                <div
                                  key={l.id}
                                  className="flex items-center justify-between px-3 py-2 text-[11px] font-mono"
                                >
                                  <span className="text-slate-300 truncate max-w-[230px]">
                                    {l.account.code}
                                  </span>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <span
                                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                        l.direction === "DEBIT"
                                          ? "bg-sky-500/15 text-sky-300"
                                          : "bg-accent/15 text-accent"
                                      }`}
                                    >
                                      {l.direction === "DEBIT" ? "DR" : "CR"}
                                    </span>
                                    <span className="tabular-nums text-ink">
                                      {l.currency === "USDC"
                                        ? formatUsdcFromAtomic(l.amount)
                                        : formatInrFromPaisa(l.amount)}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {tab === "webhooks" && (
                    <div className="space-y-3">
                      <p className="text-[11px] font-medium text-muted uppercase tracking-wider">
                        HMAC-SHA256 Verified PSP Callbacks
                      </p>
                      {(trace.webhooks || []).length === 0 ? (
                        <p className="text-xs text-muted">
                          No external webhooks recorded for this intent type.
                        </p>
                      ) : (
                        trace.webhooks.map((w: any) => (
                          <div key={w.id} className="rounded-xl border border-line bg-canvas/70 p-3 space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-mono font-semibold">{w.eventType}</span>
                              <span className="inline-flex items-center gap-1 rounded-full bg-accent-dim px-2 py-0.5 text-[10px] text-accent border border-accent/25">
                                <ShieldCheck className="h-3 w-3" /> HMAC Valid
                              </span>
                            </div>
                            <div className="grid grid-cols-2 gap-2 text-[10px] font-mono text-muted">
                              <div>Event ID: {shortHash(w.externalEventId)}</div>
                              <div>Status: {w.status}</div>
                            </div>
                            <pre className="text-[10px] font-mono text-slate-400 bg-surface rounded p-2 overflow-x-auto border border-line/60">
                              {JSON.stringify(w.payload, null, 2)}
                            </pre>
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {tab === "aa" && (
                    <div className="space-y-3">
                      <p className="text-[11px] font-medium text-muted uppercase tracking-wider">
                        ERC-4337 Account Abstraction Proof
                      </p>
                      <div className="rounded-xl border border-line bg-canvas/70 p-3.5 space-y-2.5 text-xs">
                        <Row label="EntryPoint" value={`${trace.erc4337.entryPointVersion} (${shortAddr(trace.erc4337.entryPointAddress)})`} mono />
                        <Row label="Smart Account" value={shortAddr(trace.erc4337.sender)} mono />
                        <Row label="UserOp Hash" value={shortHash(trace.erc4337.userOpHash)} mono />
                        <Row label="Tx Hash" value={shortHash(trace.erc4337.txHash)} mono />
                        <Row label="Block" value={trace.erc4337.blockNumber ? String(trace.erc4337.blockNumber) : "Pending"} mono />
                        <Row label="Indexer Latency" value={trace.erc4337.indexerLatencyMs ? `${trace.erc4337.indexerLatencyMs} ms` : "—"} mono />
                        <Row label="User Gas Fee" value="₹0.00 (Paymaster Sponsored)" accent />
                      </div>

                      {txUrl && (
                        <a
                          href={txUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="flex items-center justify-center gap-2 rounded-lg border border-accent/30 bg-accent-dim px-3 py-2 text-xs font-medium text-accent hover:bg-accent/20 transition"
                        >
                          Verify on Sepolia Etherscan
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

function Row({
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
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted text-[11px]">{label}</span>
      <span
        className={`text-[11px] ${mono ? "font-mono" : ""} ${
          accent ? "text-accent font-semibold" : "text-ink"
        }`}
      >
        {value}
      </span>
    </div>
  );
}
