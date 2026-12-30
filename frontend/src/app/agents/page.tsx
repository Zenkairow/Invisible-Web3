"use client";

import React, { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  AlertOctagon,
  Bot,
  Code2,
  Play,
  Plus,
  ShieldOff,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { formatUsdcFromAtomic, relativeTime, shortAddr } from "@/lib/format";
import { StatusPill } from "@/components/ui/StatusPill";

export default function AgentsPage() {
  const { overview, refreshOverview, openXRay } = useAuth();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openCreate, setOpenCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    name: "Cloud GPU Copilot",
    purpose: "Automated inference & compute API purchases under strict daily limits.",
    maxPerTxUsdc: "10",
    dailyCapUsdc: "50",
    validDays: 30,
  });

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const res = await apiFetch<any>("/api/agents", {
        method: "POST",
        body: JSON.stringify({
          name: form.name.trim(),
          purpose: form.purpose.trim(),
          maxPerTxUsdc: form.maxPerTxUsdc.trim(),
          dailyCapUsdc: form.dailyCapUsdc.trim(),
          validDays: Number(form.validDays),
        }),
      });
      toast.success(`Agent "${res.agent?.name || form.name}" created with scoped session key`);
      setOpenCreate(false);
      setForm({
        name: "Cloud GPU Copilot",
        purpose: "Automated inference & compute API purchases under strict daily limits.",
        maxPerTxUsdc: "10",
        dailyCapUsdc: "50",
        validDays: 30,
      });
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message || "Could not create AI agent");
    } finally {
      setCreating(false);
    }
  };

  const runSpend = async (agentId: string, amountUsdc: string, vendor: string) => {
    setBusyId(agentId);
    try {
      const res = await apiFetch<any>(`/api/agents/${agentId}/spend`, {
        method: "POST",
        idempotent: true,
        body: JSON.stringify({ amountUsdc, vendor }),
      });
      toast.success(
        res.intent?.status === "SETTLED"
          ? `Agent paid $${amountUsdc} gaslessly!`
          : `Agent purchase of $${amountUsdc} queued for settlement!`
      );
      if (res.intent?.id) openXRay(res.intent.id);
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
      await refreshOverview();
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async (agentId: string) => {
    setBusyId(agentId);
    try {
      await apiFetch(`/api/agents/${agentId}/revoke`, { method: "POST" });
      toast.success("Session key revoked");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const intents = overview?.intents || [];

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Programmable AI Agents</h1>
            <p className="text-xs text-muted mt-1">
              Scoped ERC-4337 session keys on{" "}
              <span className="font-mono text-ink">InvisibleAccount.sol</span> enforce ERC-20{" "}
              <span className="font-mono">maxPerTxUsdc</span> and rolling 24h{" "}
              <span className="font-mono">dailyCapUsdc</span> directly on-chain.
            </p>
          </div>
          <button
            onClick={() => setOpenCreate(true)}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-semibold text-canvas hover:bg-accent-hover transition shrink-0"
          >
            <Plus className="h-4 w-4" /> Create AI Agent
          </button>
        </div>

        <div className="grid gap-4">
          {(overview?.agents || []).length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-surface p-10 text-center space-y-2">
              <Bot className="h-6 w-6 text-muted mx-auto" />
              <p className="text-sm font-medium">No AI agents configured</p>
              <p className="text-xs text-muted">
                Create a bounded session key to automate API spend with zero custody risk.
              </p>
            </div>
          ) : (
            (overview?.agents || []).map((ag: any) => {
              const pct = Math.min(
                100,
                Math.round((Number(ag.spentTodayUsdc) / Math.max(1, Number(ag.dailyCapUsdc))) * 100)
              );
              const agentHistory = intents
                .filter((it: any) => it.agentId === ag.id)
                .slice(0, 6);
              const blockedCount = agentHistory.filter((it: any) => it.status === "FAILED").length;
              const allowedSample = Math.max(
                1,
                Math.min(8, Math.floor(Number(ag.maxPerTxUsdc) / 1_000_000))
              );
              const overLimitSample = Math.max(
                50,
                Math.ceil(Number(ag.maxPerTxUsdc) / 1_000_000) * 2
              );

              return (
                <div
                  key={ag.id}
                  className="rounded-2xl border border-line bg-surface p-6 space-y-5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="flex items-start gap-3">
                      <div className="h-10 w-10 rounded-xl bg-accent-dim border border-accent/25 text-accent flex items-center justify-center shrink-0">
                        <Bot className="h-5 w-5" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-sm font-semibold">{ag.name}</h3>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium border ${
                              ag.active
                                ? "bg-accent-dim text-accent border-accent/30"
                                : "bg-danger/10 text-danger border-danger/30"
                            }`}
                          >
                            {ag.active ? "Active Session Key" : "Revoked"}
                          </span>
                          {blockedCount > 0 && (
                            <span className="rounded-full bg-danger/10 border border-danger/30 px-2 py-0.5 text-[10px] font-mono text-danger">
                              {blockedCount} blocked
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted mt-0.5">{ag.purpose}</p>
                        <p className="text-[11px] font-mono text-muted mt-1">
                          Key: {shortAddr(ag.sessionKeyAddress)} · Selector:{" "}
                          {ag.allowedSelector || "any"}
                          {ag.validUntil
                            ? ` · Expires ${new Date(ag.validUntil).toLocaleDateString("en-IN", {
                                month: "short",
                                day: "numeric",
                              })}`
                            : ""}
                        </p>
                      </div>
                    </div>
                    <div className="text-left sm:text-right font-mono text-xs space-y-0.5 tabular-nums">
                      <p>
                        Max / Tx:{" "}
                        <strong className="text-ink">
                          {formatUsdcFromAtomic(ag.maxPerTxUsdc)}
                        </strong>
                      </p>
                      <p>
                        Daily Cap:{" "}
                        <strong className="text-ink">
                          {formatUsdcFromAtomic(ag.dailyCapUsdc)}
                        </strong>
                      </p>
                    </div>
                  </div>

                  {/* Rolling 24h budget bar */}
                  <div className="space-y-1.5">
                    <div className="flex justify-between text-[11px] font-mono text-muted tabular-nums">
                      <span>Spent in current 24h window</span>
                      <span>
                        {formatUsdcFromAtomic(ag.spentTodayUsdc)} /{" "}
                        {formatUsdcFromAtomic(ag.dailyCapUsdc)} ({pct}%)
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-canvas border border-line overflow-hidden">
                      <motion.div
                        initial={{ width: 0 }}
                        animate={{ width: `${pct}%` }}
                        transition={{ duration: 0.45, ease: "easeOut" }}
                        className={`h-full transition-colors ${
                          pct >= 90 ? "bg-warn" : "bg-accent"
                        }`}
                      />
                    </div>
                  </div>

                  {ag.active && (
                    <div className="flex flex-wrap gap-2.5">
                      <button
                        disabled={busyId === ag.id}
                        onClick={() =>
                          runSpend(ag.id, String(allowedSample), "GPU Inference API")
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                      >
                        <Play className="h-3.5 w-3.5" /> Run Allowed Purchase (${allowedSample})
                      </button>
                      <button
                        disabled={busyId === ag.id}
                        onClick={() =>
                          runSpend(ag.id, String(overLimitSample), "Rogue Transfer Attempt")
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs font-medium text-danger hover:bg-danger/20 transition disabled:opacity-60"
                      >
                        <AlertOctagon className="h-3.5 w-3.5" /> Test Over-Limit Attack ($
                        {overLimitSample})
                      </button>
                      <button
                        disabled={busyId === ag.id}
                        onClick={() => revoke(ag.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3.5 py-2 text-xs text-muted hover:text-ink transition sm:ml-auto disabled:opacity-60"
                      >
                        <ShieldOff className="h-3.5 w-3.5" /> Revoke Key
                      </button>
                    </div>
                  )}

                  {/* Per-agent recent activity & blocked attack history */}
                  <div className="rounded-xl border border-line bg-canvas/70 overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-line flex items-center justify-between">
                      <span className="text-[11px] font-medium text-muted uppercase tracking-wider">
                        Recent Activity & Blocked Attempts
                      </span>
                      <span className="text-[10px] font-mono text-muted">
                        Click row for X-Ray proof
                      </span>
                    </div>
                    {agentHistory.length === 0 ? (
                      <p className="px-4 py-4 text-xs text-muted">
                        No spend attempts yet for this session key.
                      </p>
                    ) : (
                      <div className="divide-y divide-line/60">
                        {agentHistory.map((it: any) => (
                          <button
                            key={it.id}
                            onClick={() => openXRay(it.id)}
                            className="w-full px-4 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-elevated/40 transition group"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-xs font-medium truncate">
                                  {it.metadata?.vendor || "API Spend"}
                                </span>
                                <StatusPill status={it.status} />
                              </div>
                              <p
                                className={`text-[11px] font-mono truncate mt-0.5 ${
                                  it.status === "FAILED" ? "text-danger" : "text-muted"
                                }`}
                              >
                                {it.failureReason
                                  ? it.failureReason
                                  : `Sponsored UserOp · ${relativeTime(it.createdAt)}`}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span
                                className={`text-xs font-mono font-semibold tabular-nums ${
                                  it.status === "FAILED" ? "text-danger line-through" : "text-ink"
                                }`}
                              >
                                {formatUsdcFromAtomic(it.cryptoAmountUsdc)}
                              </span>
                              <Code2 className="h-3.5 w-3.5 text-muted group-hover:text-accent transition" />
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Create AI Agent Modal */}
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
              className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 space-y-5 shadow-2xl"
            >
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold">Create AI Agent</h3>
                  <p className="text-[11px] text-muted mt-0.5">
                    Provisions an encrypted, policy-bounded ERC-4337 session key.
                  </p>
                </div>
                <button
                  onClick={() => setOpenCreate(false)}
                  className="text-muted hover:text-ink"
                  aria-label="Close modal"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <form onSubmit={handleCreate} className="space-y-3.5">
                <div>
                  <label className="text-xs text-muted block mb-1">Agent Name</label>
                  <input
                    required
                    minLength={2}
                    maxLength={60}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                    placeholder="Cloud GPU Copilot"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted block mb-1">Purpose / Policy Scope</label>
                  <textarea
                    required
                    rows={2}
                    minLength={3}
                    maxLength={200}
                    value={form.purpose}
                    onChange={(e) => setForm({ ...form, purpose: e.target.value })}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                    placeholder="Automated API usage capped daily"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-muted block mb-1">Max Per Tx (USDC)</label>
                    <input
                      required
                      value={form.maxPerTxUsdc}
                      onChange={(e) => setForm({ ...form, maxPerTxUsdc: e.target.value })}
                      className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono tabular-nums focus:border-accent focus:outline-none"
                      placeholder="10"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-muted block mb-1">Daily Cap (USDC)</label>
                    <input
                      required
                      value={form.dailyCapUsdc}
                      onChange={(e) => setForm({ ...form, dailyCapUsdc: e.target.value })}
                      className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono tabular-nums focus:border-accent focus:outline-none"
                      placeholder="50"
                    />
                  </div>
                </div>
                <div>
                  <label className="text-xs text-muted block mb-1">Validity Window (Days)</label>
                  <input
                    required
                    type="number"
                    min={1}
                    max={365}
                    value={form.validDays}
                    onChange={(e) => setForm({ ...form, validDays: Number(e.target.value) })}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono tabular-nums focus:border-accent focus:outline-none"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setOpenCreate(false)}
                    className="rounded-lg border border-line bg-elevated px-3.5 py-2 text-xs text-muted hover:text-ink transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={creating}
                    className="rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                  >
                    {creating ? "Provisioning Key…" : "Issue Scoped Session Key"}
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </AppShell>
  );
}
