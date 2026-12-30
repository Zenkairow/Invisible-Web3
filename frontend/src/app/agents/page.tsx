"use client";

import React, { useState } from "react";
import { AlertOctagon, Bot, Play, ShieldOff } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { formatUsdcFromAtomic, shortAddr } from "@/lib/format";

export default function AgentsPage() {
  const { overview, refreshOverview, openXRay } = useAuth();
  const [busyId, setBusyId] = useState<string | null>(null);

  const runSpend = async (agentId: string, amountUsdc: string, vendor: string) => {
    setBusyId(agentId);
    try {
      const res = await apiFetch<any>(`/api/agents/${agentId}/spend`, {
        method: "POST",
        idempotent: true,
        body: JSON.stringify({ amountUsdc, vendor }),
      });
      toast.success(`Agent paid $${amountUsdc} gaslessly!`);
      openXRay(res.intent.id);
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

  return (
    <AppShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Programmable AI Agents</h1>
          <p className="text-xs text-muted mt-1">
            Scoped ERC-4337 session keys on <span className="font-mono text-ink">InvisibleAccount.sol</span>{" "}
            enforce ERC-20 <span className="font-mono">maxPerTxUsdc</span> and rolling 24h{" "}
            <span className="font-mono">dailyCapUsdc</span> directly on-chain.
          </p>
        </div>

        <div className="grid gap-4">
          {(overview?.agents || []).map((ag: any) => {
            const pct = Math.min(
              100,
              Math.round((Number(ag.spentTodayUsdc) / Math.max(1, Number(ag.dailyCapUsdc))) * 100)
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
                      <div className="flex items-center gap-2">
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
                      </div>
                      <p className="text-xs text-muted mt-0.5">{ag.purpose}</p>
                      <p className="text-[11px] font-mono text-muted mt-1">
                        Key: {shortAddr(ag.sessionKeyAddress)} · Selector: {ag.allowedSelector || "any"}
                      </p>
                    </div>
                  </div>
                  <div className="text-left sm:text-right font-mono text-xs space-y-0.5">
                    <p>
                      Max / Tx: <strong className="text-ink">{formatUsdcFromAtomic(ag.maxPerTxUsdc)}</strong>
                    </p>
                    <p>
                      Daily Cap: <strong className="text-ink">{formatUsdcFromAtomic(ag.dailyCapUsdc)}</strong>
                    </p>
                  </div>
                </div>

                {/* Rolling 24h budget bar */}
                <div className="space-y-1.5">
                  <div className="flex justify-between text-[11px] font-mono text-muted">
                    <span>Spent in current 24h window</span>
                    <span>
                      {formatUsdcFromAtomic(ag.spentTodayUsdc)} / {formatUsdcFromAtomic(ag.dailyCapUsdc)} ({pct}%)
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-canvas border border-line overflow-hidden">
                    <div
                      className="h-full bg-accent transition-all duration-500"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>

                {ag.active && (
                  <div className="flex flex-wrap gap-2.5">
                    <button
                      disabled={busyId === ag.id}
                      onClick={() => runSpend(ag.id, "8", "GPU Inference API")}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition"
                    >
                      <Play className="h-3.5 w-3.5" /> Run Allowed Purchase ($8)
                    </button>
                    <button
                      disabled={busyId === ag.id}
                      onClick={() => runSpend(ag.id, "50", "Rogue Transfer Attempt")}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs font-medium text-danger hover:bg-danger/20 transition"
                    >
                      <AlertOctagon className="h-3.5 w-3.5" /> Test Over-Limit Attack ($50)
                    </button>
                    <button
                      disabled={busyId === ag.id}
                      onClick={() => revoke(ag.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-3.5 py-2 text-xs text-muted hover:text-ink transition ml-auto"
                    >
                      <ShieldOff className="h-3.5 w-3.5" /> Revoke Key
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </AppShell>
  );
}
