"use client";

import React, { useEffect, useState } from "react";
import { Activity, AlertTriangle, CheckCircle2, ShieldCheck, Zap } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { formatUsdcFromAtomic } from "@/lib/format";

export default function OpsConsolePage() {
  const { user, lastSseEvent, openXRay } = useAuth();
  const [data, setData] = useState<any>(null);

  const load = async () => {
    try {
      const res = await apiFetch<any>("/api/ops/overview");
      setData(res);
    } catch (err: any) {
      toast.error(err.message);
    }
  };

  useEffect(() => {
    load();
  }, [lastSseEvent?.ts]);

  const ratioPct = data?.solvency
    ? (data.solvency.reserveRatioBps / 100).toFixed(2)
    : "—";

  const toggleBreaker = async (key: string, current: boolean) => {
    try {
      await apiFetch("/api/ops/circuit-breakers", {
        method: "PATCH",
        body: JSON.stringify({ [key]: !current }),
      });
      toast.success(`Updated ${key}`);
      load();
    } catch (err: any) {
      toast.error(err.message || "OPS_ADMIN required to toggle circuit breakers");
    }
  };

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Ops, Solvency & Risk Console</h1>
            <p className="text-xs text-muted mt-1">
              Zero manual deposit/withdrawal approvals! This console tracks live Proof of Solvency,
              Paymaster economics, and automated exception handling.
            </p>
          </div>
          {user?.role !== "OPS_ADMIN" && (
            <span className="rounded-full border border-line bg-elevated px-2.5 py-1 text-[10px] font-mono text-muted">
              Read-Only Demo View
            </span>
          )}
        </div>

        {/* Top KPI cards */}
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <KpiCard
            icon={ShieldCheck}
            label="Proof of Solvency"
            value={`${ratioPct}%`}
            sub={data?.solvency?.isSolvent ? "Assets ≥ User Liabilities" : "ALERT: Under-collateralized"}
            accent={data?.solvency?.isSolvent !== false}
          />
          <KpiCard
            icon={Activity}
            label="Vault Liquidity"
            value={formatUsdcFromAtomic(data?.solvency?.vaultBalanceUsdc)}
            sub={`User liabilities: ${formatUsdcFromAtomic(data?.solvency?.ledgerLiabilityUsdc)}`}
          />
          <KpiCard
            icon={Zap}
            label="Sponsored UserOps"
            value={String(data?.paymaster?.totalSponsoredOps ?? 0)}
            sub={`Avg gas: ₹${((data?.paymaster?.avgGasPerOpInrPaisa || 0) / 100).toFixed(2)} / op`}
          />
          <KpiCard
            icon={AlertTriangle}
            label="Open Exceptions"
            value={String(data?.metrics?.openExceptions ?? 0)}
            sub="Happy-path auto-settled 100%"
            accent={(data?.metrics?.openExceptions ?? 0) === 0}
          />
        </div>

        {/* Circuit Breakers */}
        <section className="rounded-2xl border border-line bg-surface p-5 space-y-4">
          <h2 className="text-sm font-semibold">Emergency Circuit Breakers</h2>
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              { key: "onrampPaused", label: "INR On-Ramp" },
              { key: "offrampPaused", label: "UPI Off-Ramp" },
              { key: "sponsorshipPaused", label: "Gas Sponsorship" },
              { key: "invoicesPaused", label: "Invoice Escrow" },
            ].map((b) => {
              const paused = Boolean(data?.circuitBreakers?.[b.key]);
              return (
                <button
                  key={b.key}
                  disabled={user?.role !== "OPS_ADMIN"}
                  onClick={() => toggleBreaker(b.key, paused)}
                  className={`rounded-xl border p-3.5 text-left transition ${
                    paused
                      ? "border-danger/40 bg-danger/10"
                      : "border-line bg-canvas hover:border-accent/40"
                  } disabled:opacity-75 disabled:cursor-not-allowed`}
                >
                  <p className="text-xs font-medium">{b.label}</p>
                  <p
                    className={`text-[11px] font-mono mt-1 ${
                      paused ? "text-danger" : "text-accent"
                    }`}
                  >
                    {paused ? "PAUSED" : "OPERATIONAL"}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Exception Queue (only anomalies / chaos tests!) */}
        <section className="rounded-2xl border border-line bg-surface overflow-hidden">
          <div className="px-6 py-4 border-b border-line flex items-center justify-between">
            <h2 className="text-sm font-semibold">Exception & Auto-Heal Queue</h2>
            <span className="text-[11px] text-muted font-mono">Only anomalies appear here</span>
          </div>
          <div className="divide-y divide-line">
            {(!data?.exceptions || data.exceptions.length === 0) ? (
              <div className="p-8 text-center text-xs text-muted flex flex-col items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-accent" />
                Zero open exceptions — try a Chaos Test (`Name Mismatch` or `Payout Failed`) on
                Home to watch this queue react live!
              </div>
            ) : (
              data.exceptions.map((ex: any) => (
                <div
                  key={ex.id}
                  className="px-6 py-4 flex items-center justify-between gap-4 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-warn">{ex.category}</span>
                      <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] font-mono">
                        {ex.status}
                      </span>
                    </div>
                    <p className="text-muted mt-1">{ex.summary}</p>
                  </div>
                  {ex.intentId && (
                    <button
                      onClick={() => openXRay(ex.intentId)}
                      className="rounded-lg border border-line bg-elevated px-3 py-1.5 hover:border-accent/50"
                    >
                      Inspect X-Ray
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </AppShell>
  );
}

function KpiCard({
  icon: Icon,
  label,
  value,
  sub,
  accent,
}: {
  icon: any;
  label: string;
  value: string;
  sub: string;
  accent?: boolean;
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface p-5 space-y-2">
      <div className="flex items-center justify-between text-muted">
        <span className="text-xs">{label}</span>
        <Icon className={`h-4 w-4 ${accent ? "text-accent" : "text-muted"}`} />
      </div>
      <p
        className={`text-2xl font-mono font-semibold tabular-nums ${
          accent ? "text-accent" : "text-ink"
        }`}
      >
        {value}
      </p>
      <p className="text-[11px] text-muted">{sub}</p>
    </div>
  );
}
