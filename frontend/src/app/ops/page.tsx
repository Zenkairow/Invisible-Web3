"use client";

import React, { useCallback, useEffect, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Download,
  RefreshCw,
  Rocket,
  ShieldAlert,
  ShieldCheck,
  Webhook,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { API_BASE, apiFetch, getAccessToken } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";
import { formatUsdcFromAtomic, relativeTime, shortHash } from "@/lib/format";

type OpsTab = "exceptions" | "webhooks" | "audit";

const WEI_PER_ETH = BigInt("1000000000000000000");
const WEI_PER_0001_ETH = BigInt("100000000000000");

function formatEthFromWei(wei?: string | number | bigint | null): string {
  if (wei === null || wei === undefined) return "0.0000";
  try {
    const val = BigInt(wei);
    const whole = val / WEI_PER_ETH;
    const frac = ((val % WEI_PER_ETH) / WEI_PER_0001_ETH).toString().padStart(4, "0");
    return `${whole}.${frac}`;
  } catch {
    return "0.0000";
  }
}

export default function OpsConsolePage() {
  const { user, overview, lastSseEvent, openXRay } = useAuth();
  const [data, setData] = useState<any>(null);
  const [tab, setTab] = useState<OpsTab>("exceptions");
  const [webhooks, setWebhooks] = useState<any[] | null>(null);
  const [webhookStatusFilter, setWebhookStatusFilter] = useState<string>("");
  const [resolving, setResolving] = useState<any | null>(null);
  const [resolutionText, setResolutionText] = useState("");
  const [busyResolve, setBusyResolve] = useState(false);
  const [downloadingCsv, setDownloadingCsv] = useState<"audit" | "ledger" | null>(null);
  const [preflight, setPreflight] = useState<{
    checks: Array<{ id: string; label: string; status: "pass" | "warn" | "fail"; detail: string }>;
    readyForProd: boolean;
  } | null>(null);
  const [reconciling, setReconciling] = useState(false);

  const isOpsAdmin = user?.role === "OPS_ADMIN";

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<any>("/api/ops/overview");
      setData(res);
    } catch (err: any) {
      toast.error(err.message);
    }
  }, []);

  const loadPreflight = useCallback(async () => {
    try {
      const res = await apiFetch<{
        checks: Array<{
          id: string;
          label: string;
          status: "pass" | "warn" | "fail";
          detail: string;
        }>;
        readyForProd: boolean;
      }>("/api/ops/preflight");
      setPreflight(res);
    } catch {
      // non-fatal if read-only role or unavailable
    }
  }, []);

  const runSolvencyCheck = async () => {
    if (reconciling) return;
    setReconciling(true);
    try {
      const res = await apiFetch<{ ok: boolean; snapshot?: any; error?: string }>(
        "/api/ops/reconcile",
        { method: "POST" }
      );
      if (!res.ok) throw new Error(res.error || "Reconciliation failed");
      const ratio = res.snapshot?.reserveRatioBps
        ? (Number(res.snapshot.reserveRatioBps) / 100).toFixed(2)
        : "—";
      toast.success(`Solvency snapshot recorded — reserve ratio ${ratio}%`);
      await Promise.all([load(), loadPreflight()]);
    } catch (err: any) {
      toast.error(err.message || "Could not run solvency reconciliation");
    } finally {
      setReconciling(false);
    }
  };

  const loadWebhooks = useCallback(async (statusFilter?: string) => {
    try {
      const q = new URLSearchParams({ page: "1", limit: "30" });
      if (statusFilter) q.set("status", statusFilter);
      const res = await apiFetch<any>(`/api/ops/webhooks?${q.toString()}`);
      setWebhooks(res.items || []);
    } catch (err: any) {
      toast.error(err.message);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void load();
      void loadPreflight();
    }, 0);
    return () => clearTimeout(t);
  }, [load, loadPreflight, lastSseEvent?.ts]);

  useEffect(() => {
    if (tab !== "webhooks") return;
    const t = setTimeout(() => {
      void loadWebhooks(webhookStatusFilter || undefined);
    }, 0);
    return () => clearTimeout(t);
  }, [tab, webhookStatusFilter, loadWebhooks, lastSseEvent?.ts]);

  const ratioPct = data?.solvency ? (data.solvency.reserveRatioBps / 100).toFixed(2) : "—";
  const lowEthAlert = Boolean(data?.paymasterLowEthAlert ?? data?.paymaster?.lowEthAlert);
  const historyOrdered: any[] = [...(data?.solvencyHistory || [])].reverse();
  const displayedWebhooks: any[] = webhooks ?? data?.webhookReceipts ?? [];
  const fxSource = overview?.fxMeta?.source;

  const downloadCsv = async (kind: "audit" | "ledger") => {
    if (downloadingCsv) return;
    setDownloadingCsv(kind);
    try {
      const token = getAccessToken();
      const headers = new Headers();
      if (token) headers.set("Authorization", `Bearer ${token}`);
      const endpoint =
        kind === "audit" ? "/api/ops/export/audit.csv" : "/api/ops/export/ledger.csv";
      const res = await fetch(`${API_BASE}${endpoint}`, {
        method: "GET",
        headers,
        credentials: "include",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Export failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = kind === "audit" ? "audit-log.csv" : "ledger-journal.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(
        kind === "audit" ? "Exported audit-log.csv" : "Exported ledger-journal.csv"
      );
    } catch (err: any) {
      toast.error(err.message || "Could not export CSV");
    } finally {
      setDownloadingCsv(null);
    }
  };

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

  const handleResolveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolving) return;
    setBusyResolve(true);
    try {
      await apiFetch(`/api/ops/exceptions/${resolving.id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ resolution: resolutionText.trim() }),
      });
      toast.success("Exception resolved & logged to audit trail");
      setResolving(null);
      setResolutionText("");
      load();
    } catch (err: any) {
      toast.error(err.message || "Could not resolve exception");
    } finally {
      setBusyResolve(false);
    }
  };

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Ops, Solvency & Risk Console</h1>
            <p className="text-xs text-muted mt-1">
              Zero manual deposit/withdrawal approvals! This console tracks live Proof of Solvency,
              Paymaster economics, HMAC webhook delivery, and automated exception handling.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <span
              title={
                overview?.fxMeta
                  ? `1 USDC = ₹${Number(overview.fxRateInrPerUsdc).toFixed(2)} · 1 ETH = ₹${Number(
                      overview.fxMeta.inrPerEth
                    ).toLocaleString("en-IN")}`
                  : "FX rate source"
              }
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-mono ${
                fxSource === "live"
                  ? "border-accent/30 bg-accent-dim text-accent"
                  : "border-line bg-elevated text-muted"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  fxSource === "live" ? "bg-accent" : "bg-muted"
                }`}
              />
              {fxSource === "live" ? "Live FX" : "Fallback FX"}
            </span>
            <button
              type="button"
              disabled={reconciling}
              onClick={runSolvencyCheck}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[11px] font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${reconciling ? "animate-spin" : ""}`} />
              {reconciling ? "Reconciling…" : "Run Solvency Check"}
            </button>
            <button
              type="button"
              disabled={downloadingCsv !== null}
              onClick={() => downloadCsv("audit")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-[11px] font-medium text-ink hover:border-accent/50 transition disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5 text-accent" />
              {downloadingCsv === "audit" ? "Exporting…" : "Export Audit CSV"}
            </button>
            <button
              type="button"
              disabled={downloadingCsv !== null}
              onClick={() => downloadCsv("ledger")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-[11px] font-medium text-ink hover:border-accent/50 transition disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5 text-accent" />
              {downloadingCsv === "ledger" ? "Exporting…" : "Export Ledger CSV"}
            </button>
            {!isOpsAdmin && (
              <span className="rounded-full border border-line bg-elevated px-2.5 py-1 text-[10px] font-mono text-muted w-fit shrink-0">
                Read-Only Demo View
              </span>
            )}
          </div>
        </div>

        {/* Paymaster low-ETH warning banner */}
        {lowEthAlert && (
          <div className="rounded-2xl border border-warn/40 bg-warn/10 px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-5 w-5 text-warn shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-warn">
                  Paymaster Low-ETH Warning (&lt; 0.05 ETH)
                </p>
                <p className="text-xs text-ink/85 mt-0.5">
                  SponsorPaymaster EntryPoint deposit is{" "}
                  <span className="font-mono font-semibold tabular-nums">
                    {formatEthFromWei(data?.paymaster?.depositEthWei)} ETH
                  </span>
                  . Top up Sepolia ETH to avoid gas sponsorship interruptions.
                </p>
              </div>
            </div>
            <span className="rounded-full border border-warn/40 bg-canvas/50 px-2.5 py-1 text-[10px] font-mono text-warn w-fit shrink-0">
              Threshold: 0.0500 ETH
            </span>
          </div>
        )}

        {/* Top KPI cards */}
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <KpiCard
            icon={ShieldCheck}
            label="Proof of Solvency"
            value={`${ratioPct}%`}
            sub={
              data?.solvency?.isSolvent ? "Assets ≥ User Liabilities" : "ALERT: Under-collateralized"
            }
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

        {/* Solvency Ratio Trend Bar */}
        <section className="rounded-2xl border border-line bg-surface p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Solvency Ratio Trend</h2>
              <p className="text-[11px] text-muted mt-0.5">
                Last {historyOrdered.length || 0} automated Proof-of-Solvency snapshots (100% line
                marks full reserve backing).
              </p>
            </div>
            <span className="text-xs font-mono text-accent tabular-nums">Current: {ratioPct}%</span>
          </div>

          {historyOrdered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line bg-canvas/60 px-4 py-6 text-center text-xs text-muted">
              Solvency snapshots populate automatically once the reconciler writes its first record.
            </div>
          ) : (
            <div className="rounded-xl border border-line bg-canvas p-4 space-y-2">
              <div className="relative h-28 flex items-end gap-1.5">
                {/* 100% reference line */}
                <div
                  className="absolute left-0 right-0 border-t border-dashed border-accent/40 pointer-events-none"
                  style={{ bottom: "66.6%" }}
                >
                  <span className="absolute right-0 -top-4 text-[9px] font-mono text-accent/80">
                    100%
                  </span>
                </div>
                {historyOrdered.map((snap: any) => {
                  const pct = Number(snap.reserveRatioBps) / 100;
                  const heightPct = Math.max(8, Math.min(100, (pct / 150) * 100));
                  const ok = Boolean(snap.isSolvent);
                  return (
                    <div
                      key={snap.id}
                      title={`${new Date(snap.createdAt).toLocaleString("en-IN")} · ${pct.toFixed(
                        2
                      )}% · Vault ${formatUsdcFromAtomic(
                        snap.vaultBalanceUsdc
                      )} vs Liability ${formatUsdcFromAtomic(snap.ledgerLiabilityUsdc)}`}
                      className="flex-1 h-full flex items-end group"
                    >
                      <div
                        className={`w-full rounded-t-sm transition-all ${
                          ok
                            ? "bg-accent/70 group-hover:bg-accent"
                            : "bg-danger/70 group-hover:bg-danger"
                        }`}
                        style={{ height: `${heightPct}%` }}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-between text-[10px] font-mono text-muted">
                <span>
                  {new Date(historyOrdered[0].createdAt).toLocaleTimeString("en-IN", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
                <span>
                  {new Date(
                    historyOrdered[historyOrdered.length - 1].createdAt
                  ).toLocaleTimeString("en-IN", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
            </div>
          )}
        </section>

        {/* Launch Readiness Checklist */}
        <section className="rounded-2xl border border-line bg-surface p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Rocket className="h-4 w-4 text-accent shrink-0" />
              <div>
                <h2 className="text-sm font-semibold">Launch Readiness Checklist</h2>
                <p className="text-[11px] text-muted">
                  Live non-secret preflight diagnostics from <span className="font-mono">/api/ops/preflight</span>.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {preflight && (
                <span
                  className={`rounded-full border px-2.5 py-0.5 text-[10px] font-mono ${
                    preflight.readyForProd
                      ? "border-accent/35 bg-accent-dim text-accent"
                      : "border-warn/35 bg-warn/10 text-warn"
                  }`}
                >
                  {preflight.readyForProd ? "READY FOR PROD" : "ACTION NEEDED"}
                </span>
              )}
              <button
                type="button"
                onClick={loadPreflight}
                className="rounded-lg border border-line bg-elevated p-1.5 text-muted hover:text-ink hover:border-accent/40 transition"
                title="Refresh preflight checklist"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {!preflight ? (
            <div className="rounded-xl border border-dashed border-line bg-canvas/60 px-4 py-5 text-center text-xs text-muted">
              Loading preflight checks…
            </div>
          ) : (
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {preflight.checks.map((chk) => (
                <div
                  key={chk.id}
                  className={`rounded-xl border p-3 space-y-1 ${
                    chk.status === "pass"
                      ? "border-accent/25 bg-canvas/80"
                      : chk.status === "warn"
                      ? "border-warn/30 bg-warn/5"
                      : "border-danger/35 bg-danger/5"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium truncate">{chk.label}</span>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[9px] font-mono uppercase shrink-0 ${
                        chk.status === "pass"
                          ? "border-accent/30 bg-accent-dim text-accent"
                          : chk.status === "warn"
                          ? "border-warn/35 bg-warn/10 text-warn"
                          : "border-danger/35 bg-danger/10 text-danger"
                      }`}
                    >
                      {chk.status}
                    </span>
                  </div>
                  <p className="text-[11px] font-mono text-muted leading-snug break-words">
                    {chk.detail}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>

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
                  disabled={!isOpsAdmin}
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

        {/* Tabbed Telemetry Console: Exceptions | Webhook Receipts | Audit Log */}
        <section className="rounded-2xl border border-line bg-surface overflow-hidden">
          <div className="flex items-center justify-between gap-2 px-4 pt-2 border-b border-line overflow-x-auto">
            <div className="flex items-center gap-1">
              {[
                {
                  id: "exceptions" as OpsTab,
                  label: "Exceptions",
                  icon: AlertTriangle,
                  count: data?.exceptions?.length ?? 0,
                },
                {
                  id: "webhooks" as OpsTab,
                  label: "Webhook Receipts",
                  icon: Webhook,
                  count: displayedWebhooks.length,
                },
                {
                  id: "audit" as OpsTab,
                  label: "Audit Log",
                  icon: ClipboardList,
                  count: data?.auditLogs?.length ?? 0,
                },
              ].map((t) => {
                const Icon = t.icon;
                const active = tab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTab(t.id)}
                    className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 whitespace-nowrap transition ${
                      active
                        ? "border-accent text-accent bg-accent-dim/30"
                        : "border-transparent text-muted hover:text-ink"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {t.label}
                    <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] font-mono text-muted tabular-nums">
                      {t.count}
                    </span>
                  </button>
                );
              })}
            </div>

            {tab === "webhooks" && (
              <div className="flex items-center gap-2 pb-2 shrink-0">
                <select
                  value={webhookStatusFilter}
                  onChange={(e) => setWebhookStatusFilter(e.target.value)}
                  className="rounded-lg border border-line bg-canvas px-2 py-1 text-[11px] font-mono focus:outline-none"
                >
                  <option value="">All Statuses</option>
                  <option value="PROCESSED">PROCESSED</option>
                  <option value="DUPLICATE">DUPLICATE</option>
                  <option value="REJECTED_SIGNATURE">REJECTED_SIGNATURE</option>
                </select>
                <button
                  type="button"
                  onClick={() => loadWebhooks(webhookStatusFilter || undefined)}
                  className="rounded-lg border border-line bg-elevated p-1.5 text-muted hover:text-ink hover:border-accent/40 transition"
                  title="Refresh webhook receipts"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Exceptions Tab */}
          {tab === "exceptions" && (
            <div className="divide-y divide-line">
              {!data?.exceptions || data.exceptions.length === 0 ? (
                <div className="p-8 text-center text-xs text-muted flex flex-col items-center gap-2">
                  <CheckCircle2 className="h-5 w-5 text-accent" />
                  Zero open exceptions — try a Chaos Test (`Name Mismatch` or `Payout Failed`) on
                  Home to watch this queue react live!
                </div>
              ) : (
                data.exceptions.map((ex: any) => (
                  <div
                    key={ex.id}
                    className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono font-semibold text-warn">{ex.category}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-mono border ${
                            ex.status === "RESOLVED"
                              ? "bg-accent-dim border-accent/30 text-accent"
                              : "bg-elevated border-line text-muted"
                          }`}
                        >
                          {ex.status}
                        </span>
                        <span className="text-[10px] font-mono text-muted">
                          {relativeTime(ex.createdAt)}
                        </span>
                      </div>
                      <p className="text-muted leading-relaxed">{ex.summary}</p>
                      {ex.resolution && (
                        <p className="text-[11px] font-mono text-accent">
                          Resolution: {ex.resolution}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {ex.intentId && (
                        <button
                          onClick={() => openXRay(ex.intentId)}
                          className="rounded-lg border border-line bg-elevated px-3 py-1.5 hover:border-accent/50 transition"
                        >
                          Inspect X-Ray
                        </button>
                      )}
                      {ex.status === "OPEN" && (
                        <button
                          type="button"
                          disabled={!isOpsAdmin}
                          title={
                            isOpsAdmin
                              ? "Resolve exception with audit note"
                              : "OPS_ADMIN role required to resolve exceptions"
                          }
                          onClick={() => {
                            setResolving(ex);
                            setResolutionText("Verified and reconciled cleanly.");
                          }}
                          className="rounded-lg bg-accent px-3 py-1.5 font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          Resolve
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {/* Webhook Receipts Tab */}
          {tab === "webhooks" && (
            <div className="overflow-x-auto">
              {displayedWebhooks.length === 0 ? (
                <div className="p-8 text-center text-xs text-muted">
                  No webhook receipts recorded yet. Trigger a UPI deposit on Home to inspect live
                  HMAC-SHA256 verification and replay deduplication.
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="bg-canvas/70 border-b border-line text-[10px] font-mono uppercase tracking-wider text-muted">
                    <tr>
                      <th className="px-4 py-3">Event Type</th>
                      <th className="px-4 py-3">Event ID</th>
                      <th className="px-4 py-3">Security</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Provider</th>
                      <th className="px-4 py-3 text-right">Received</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line font-mono text-[11px]">
                    {displayedWebhooks.map((w: any) => (
                      <tr key={w.id} className="hover:bg-elevated/30 transition">
                        <td className="px-4 py-3 text-ink font-semibold">{w.eventType}</td>
                        <td className="px-4 py-3 text-muted">{shortHash(w.externalEventId)}</td>
                        <td className="px-4 py-3">
                          {w.signatureValid ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-accent-dim border border-accent/30 px-2 py-0.5 text-[10px] text-accent">
                              <ShieldCheck className="h-3 w-3" /> HMAC Valid
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-danger/10 border border-danger/30 px-2 py-0.5 text-[10px] text-danger">
                              <ShieldAlert className="h-3 w-3" /> Rejected
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] border ${
                              w.status === "DUPLICATE"
                                ? "bg-sky-500/15 border-sky-500/35 text-sky-300"
                                : w.status === "PROCESSED"
                                ? "bg-accent-dim border-accent/30 text-accent"
                                : w.status === "REJECTED_SIGNATURE"
                                ? "bg-danger/10 border-danger/30 text-danger"
                                : "bg-elevated border-line text-muted"
                            }`}
                          >
                            {w.status === "DUPLICATE" ? "DEDUPED REPLAY" : w.status}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-muted">{w.provider}</td>
                        <td className="px-4 py-3 text-right text-muted tabular-nums">
                          {relativeTime(w.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* Audit Log Tab */}
          {tab === "audit" && (
            <div className="overflow-x-auto">
              {!data?.auditLogs || data.auditLogs.length === 0 ? (
                <div className="p-8 text-center text-xs text-muted">
                  No administrative or risk actions recorded yet.
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="bg-canvas/70 border-b border-line text-[10px] font-mono uppercase tracking-wider text-muted">
                    <tr>
                      <th className="px-4 py-3">Action</th>
                      <th className="px-4 py-3">Actor</th>
                      <th className="px-4 py-3">Target</th>
                      <th className="px-4 py-3">Details</th>
                      <th className="px-4 py-3 text-right">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line text-[11px]">
                    {data.auditLogs.map((log: any) => (
                      <tr key={log.id} className="hover:bg-elevated/30 transition">
                        <td className="px-4 py-3 font-mono font-semibold text-ink">
                          {log.action}
                        </td>
                        <td className="px-4 py-3 text-muted">
                          {log.actor?.fullName || "System"}{" "}
                          {log.actor?.role ? (
                            <span className="font-mono text-[10px] text-accent">
                              ({log.actor.role})
                            </span>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 font-mono text-muted">
                          {log.targetType}
                          {log.targetId ? ` · ${shortHash(log.targetId)}` : ""}
                        </td>
                        <td className="px-4 py-3 font-mono text-[10px] text-slate-400 max-w-xs truncate">
                          {log.details ? JSON.stringify(log.details) : "—"}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-muted tabular-nums whitespace-nowrap">
                          {relativeTime(log.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Resolve Exception Modal */}
      <AnimatePresence>
        {resolving && (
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
                <div>
                  <h3 className="text-base font-semibold">Resolve Ops Exception</h3>
                  <p className="text-[11px] font-mono text-warn mt-0.5">{resolving.category}</p>
                </div>
                <button
                  onClick={() => setResolving(null)}
                  className="text-muted hover:text-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <p className="text-xs text-muted">{resolving.summary}</p>
              <form onSubmit={handleResolveSubmit} className="space-y-3">
                <div>
                  <label className="text-xs text-muted block mb-1">Resolution Note</label>
                  <textarea
                    required
                    minLength={3}
                    maxLength={300}
                    rows={3}
                    value={resolutionText}
                    onChange={(e) => setResolutionText(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                    placeholder="Document root cause and reconciliation outcome…"
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setResolving(null)}
                    className="rounded-lg border border-line bg-elevated px-3.5 py-2 text-xs text-muted hover:text-ink transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busyResolve}
                    className="rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                  >
                    {busyResolve ? "Resolving…" : "Confirm Resolution"}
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
