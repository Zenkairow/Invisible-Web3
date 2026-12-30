"use client";

import React, { useEffect, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  Save,
  ShieldCheck,
  Sparkles,
  User,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { explorerAddressUrl } from "@/lib/format";

export default function ProfilePage() {
  const { user, refreshOverview } = useAuth();
  const [fullName, setFullName] = useState(user?.fullName || "");
  const [upiVpa, setUpiVpa] = useState(user?.upiVpa || "");
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ user?: any } & Record<string, any>>("/api/profile")
      .then((res) => {
        if (cancelled) return;
        const p = res.user ?? res;
        if (p.fullName) setFullName(p.fullName);
        setUpiVpa(p.upiVpa || "");
      })
      .catch(() => {
        if (!cancelled && user) {
          setFullName(user.fullName || "");
          setUpiVpa(user.upiVpa || "");
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingProfile(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const trimmedVpa = upiVpa.trim();
      await apiFetch("/api/profile", {
        method: "PATCH",
        body: JSON.stringify({
          fullName: fullName.trim(),
          upiVpa: trimmedVpa ? trimmedVpa : null,
        }),
      });
      await refreshOverview();
      toast.success("Profile updated");
    } catch (err: any) {
      toast.error(err.message || "Could not update profile");
    } finally {
      setSaving(false);
    }
  };

  const copyWallet = async () => {
    if (!user?.smartWalletAddress) return;
    try {
      await navigator.clipboard.writeText(user.smartWalletAddress);
      setCopied(true);
      toast.success("Smart account address copied");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Could not copy address");
    }
  };

  const walletExplorerUrl = explorerAddressUrl(user?.smartWalletAddress);

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Profile & Security</h1>
            <p className="text-xs text-muted mt-1">
              Manage your payout identity, view your counterfactual ERC-4337 smart account, and
              review session protection settings.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-mono ${
                user?.role === "OPS_ADMIN"
                  ? "border-accent/40 bg-accent-dim text-accent"
                  : "border-line bg-elevated text-ink"
              }`}
            >
              <ShieldCheck className="h-3 w-3" />
              {user?.role || "USER"}
            </span>
            {user?.isSandbox && (
              <span className="inline-flex items-center gap-1 rounded-full border border-accent/25 bg-accent-dim px-2.5 py-0.5 text-[10px] font-medium text-accent">
                <Sparkles className="h-3 w-3" /> Sandbox Workspace
              </span>
            )}
          </div>
        </div>

        <div className="grid lg:grid-cols-12 gap-5">
          {/* Editable Profile Card */}
          <section className="lg:col-span-7 rounded-2xl border border-line bg-surface p-6 space-y-5">
            <div className="flex items-center gap-2.5">
              <div className="h-9 w-9 rounded-xl bg-accent-dim border border-accent/25 text-accent flex items-center justify-center shrink-0">
                <User className="h-4 w-4" />
              </div>
              <div>
                <h2 className="text-sm font-semibold">Identity & Payout Preferences</h2>
                <p className="text-[11px] text-muted">
                  Saved UPI ID is pre-filled when initiating instant withdrawals.
                </p>
              </div>
            </div>

            <form onSubmit={handleSave} className="space-y-4">
              <div className="grid sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="text-xs text-muted block mb-1">Email</label>
                  <input
                    disabled
                    value={user?.email || ""}
                    className="w-full rounded-lg border border-line bg-canvas/50 px-3 py-2 text-xs font-mono text-muted cursor-not-allowed"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted block mb-1">Handle</label>
                  <input
                    disabled
                    value={user?.handle ? `@${user.handle}` : ""}
                    className="w-full rounded-lg border border-line bg-canvas/50 px-3 py-2 text-xs font-mono text-muted cursor-not-allowed"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs text-muted block mb-1">Full Name</label>
                <input
                  required
                  minLength={2}
                  maxLength={80}
                  disabled={loadingProfile}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Aarav Sharma"
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none disabled:opacity-60"
                />
              </div>

              <div>
                <label className="text-xs text-muted block mb-1">Saved Payout UPI ID</label>
                <input
                  disabled={loadingProfile}
                  value={upiVpa}
                  onChange={(e) => setUpiVpa(e.target.value)}
                  placeholder="name@okicici"
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm font-mono focus:border-accent focus:outline-none disabled:opacity-60"
                />
                  <p className="text-[11px] text-muted mt-1">
                  Optional. Format: <span className="font-mono text-ink">name@bankhandle</span>{" "}
                  (letters, digits, <span className="font-mono">._-</span> before{" "}
                  <span className="font-mono">@</span>).
                </p>
              </div>

              <div className="pt-1 flex items-center justify-end">
                <button
                  type="submit"
                  disabled={saving || loadingProfile}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                >
                  <Save className="h-3.5 w-3.5" />
                  {saving ? "Saving…" : "Save Changes"}
                </button>
              </div>
            </form>
          </section>

          {/* Smart Account & Security Summary */}
          <div className="lg:col-span-5 space-y-5">
            <section className="rounded-2xl border border-line bg-surface p-6 space-y-4">
              <div className="flex items-center gap-2.5">
                <div className="h-9 w-9 rounded-xl bg-accent-dim border border-accent/25 text-accent flex items-center justify-center shrink-0">
                  <Wallet className="h-4 w-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold">ERC-4337 Smart Account</h2>
                  <p className="text-[11px] text-muted">
                    Deterministic counterfactual address (zero seed phrases)
                  </p>
                </div>
              </div>

              <div className="rounded-xl border border-line bg-canvas p-3.5 space-y-2">
                <p className="text-[10px] uppercase tracking-wider text-muted">
                  Smart Wallet Address
                </p>
                <p className="text-xs font-mono text-ink break-all">
                  {user?.smartWalletAddress || "—"}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={copyWallet}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-2 text-xs font-medium hover:border-accent/50 transition"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-accent" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" /> Copy Address
                    </>
                  )}
                </button>
                {walletExplorerUrl && (
                  <a
                    href={walletExplorerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-accent/30 bg-accent-dim px-3 py-2 text-xs font-medium text-accent hover:bg-accent/20 transition"
                  >
                    Etherscan <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </div>
            </section>

            <section className="rounded-2xl border border-line bg-surface p-6 space-y-3.5">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-accent" />
                <h2 className="text-sm font-semibold">Session Security</h2>
              </div>
              <div className="space-y-2.5 text-xs">
                <SecurityItem
                  icon={KeyRound}
                  title="Argon2id + HttpOnly rotating refresh cookie"
                  detail="Short-lived Bearer access token paired with rotating SameSite-protected refresh sessions."
                />
                <SecurityItem
                  icon={CheckCircle2}
                  title="AES-256-GCM encrypted agent keys"
                  detail="Scoped session keys stay encrypted at rest and never leave the backend worker."
                />
                <SecurityItem
                  icon={ShieldCheck}
                  title="Paymaster gas sponsorship (ERC-4337 v0.7)"
                  detail="Transactions settle gaslessly at ₹0.00 user fee with EntryPoint v0.7 verification."
                />
              </div>
            </section>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

function SecurityItem({
  icon: Icon,
  title,
  detail,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  detail: string;
}) {
  return (
    <div className="flex items-start gap-2.5 rounded-xl border border-line bg-canvas/70 p-3">
      <Icon className="h-3.5 w-3.5 text-accent shrink-0 mt-0.5" />
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-ink">{title}</p>
        <p className="text-[11px] text-muted leading-relaxed">{detail}</p>
      </div>
    </div>
  );
}
