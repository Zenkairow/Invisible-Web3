"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import {
  ArrowRight,
  Bot,
  CheckCircle2,
  Code2,
  FileText,
  Layers,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/context/AuthContext";
import { API_BASE } from "@/lib/api";

export default function LandingPage() {
  const router = useRouter();
  const { launchSandbox } = useAuth();
  const [launching, setLaunching] = useState(false);
  const [xrayPreview, setXrayPreview] = useState(false);
  const [metrics, setMetrics] = useState<any>(null);

  useEffect(() => {
    fetch(`${API_BASE}/api/public/metrics`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setMetrics(d))
      .catch(() => {});
  }, []);

  const handleLaunch = async () => {
    setLaunching(true);
    try {
      await launchSandbox();
      toast.success("Founder sandbox ready — zero setup required!");
      router.push("/home");
    } catch (e: any) {
      toast.error(e.message || "Could not start sandbox");
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="min-h-screen bg-canvas text-ink">
      {/* Top nav */}
      <header className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between border-b border-line/60">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-accent text-canvas flex items-center justify-center font-bold text-sm">
            IW
          </div>
          <span className="font-semibold tracking-tight">Invisible Web3</span>
          <span className="hidden sm:inline rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-mono text-muted">
            v2 · Sepolia
          </span>
        </div>
        <div className="flex items-center gap-3">
          <Link href="/auth" className="text-xs font-medium text-muted hover:text-ink transition">
            Sign In
          </Link>
          <button
            onClick={handleLaunch}
            disabled={launching}
            className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
          >
            {launching ? "Preparing…" : "Launch Live Demo"}
          </button>
        </div>
      </header>

      {/* Hero */}
      <section className="max-w-6xl mx-auto px-6 pt-16 pb-20 grid lg:grid-cols-12 gap-12 items-center">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="lg:col-span-7 space-y-6"
        >
          <div className="inline-flex items-center gap-2 rounded-full border border-accent/30 bg-accent-dim px-3 py-1 text-xs font-medium text-accent">
            <Zap className="h-3.5 w-3.5" />
            UPI-Simple UX · Zero Gas · Automated Webhook Settlement
          </div>
          <h1 className="text-4xl sm:text-5xl font-semibold tracking-tight leading-[1.08]">
            Global programmable payments — with the blockchain completely invisible.
          </h1>
          <p className="text-base text-muted leading-relaxed max-w-xl">
            Users pay in INR via UPI and settle globally in seconds with zero seed phrases, zero
            gas tokens, and zero manual approvals. Toggle{" "}
            <span className="text-ink font-medium">X-Ray Mode</span> anytime to inspect the live
            double-entry ledger, HMAC webhook proofs, and ERC-4337 v0.7 UserOperations underneath.
          </p>
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button
              onClick={handleLaunch}
              disabled={launching}
              className="inline-flex items-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
            >
              {launching ? "Spinning up sandbox…" : "Try Instant Founder Demo"}
              <ArrowRight className="h-4 w-4" />
            </button>
            <Link
              href="/auth"
              className="inline-flex items-center gap-2 rounded-xl border border-line bg-surface px-5 py-3 text-sm font-medium hover:bg-elevated transition"
            >
              Sign In with Email
            </Link>
          </div>
          <div className="flex flex-wrap items-center gap-6 pt-4 text-xs text-muted">
            <span className="font-mono">
              Reserve Ratio:{" "}
              <strong className="text-accent">{metrics?.reserveRatioPct || "100.00"}%</strong>
            </span>
            <span className="font-mono">
              EntryPoint: <strong className="text-ink">ERC-4337 v0.7</strong>
            </span>
            <span className="font-mono">
              Manual Approvals: <strong className="text-accent">0 (Automated)</strong>
            </span>
          </div>
        </motion.div>

        {/* Interactive Dual-Lens Preview */}
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.08 }}
          className="lg:col-span-5"
        >
          <div className="rounded-2xl border border-line bg-surface overflow-hidden shadow-2xl">
            <div className="flex items-center justify-between px-4 py-3 border-b border-line bg-elevated/50">
              <span className="text-xs font-medium text-muted">Live Settlement Preview</span>
              <button
                onClick={() => setXrayPreview((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium border transition ${
                  xrayPreview
                    ? "bg-accent text-canvas border-accent"
                    : "bg-canvas text-ink border-line hover:border-accent/50"
                }`}
              >
                <Code2 className="h-3 w-3" />
                {xrayPreview ? "X-Ray ON" : "View X-Ray"}
              </button>
            </div>
            <div className="p-5 space-y-4">
              {!xrayPreview ? (
                <>
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-xs text-muted">Added via UPI</p>
                      <p className="text-2xl font-mono font-semibold tabular-nums mt-0.5">
                        ₹5,000.00
                      </p>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded-full bg-accent-dim border border-accent/25 px-2.5 py-1 text-[11px] font-medium text-accent">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Settled in 2.1s
                    </span>
                  </div>
                  <div className="rounded-xl bg-canvas border border-line p-3.5 space-y-2 text-xs">
                    <div className="flex justify-between">
                      <span className="text-muted">Platform Fee</span>
                      <span className="font-mono">1.00%</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted">Network Gas Fee</span>
                      <span className="font-mono text-accent font-semibold">₹0.00</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted">Wallet / Seed Phrase</span>
                      <span className="text-ink">Not required</span>
                    </div>
                  </div>
                </>
              ) : (
                <div className="space-y-2.5 font-mono text-[11px]">
                  <div className="rounded-lg bg-canvas border border-line p-2.5">
                    <p className="text-accent font-semibold">1. HMAC-SHA256 Webhook Verified</p>
                    <p className="text-muted mt-0.5">BANK_SETTLED · replay window OK · deduped</p>
                  </div>
                  <div className="rounded-lg bg-canvas border border-line p-2.5">
                    <p className="text-sky-300 font-semibold">2. Double-Entry Journal (Σ DR = Σ CR)</p>
                    <p className="text-muted mt-0.5">DR system:fx_counter · CR user:available</p>
                  </div>
                  <div className="rounded-lg bg-canvas border border-line p-2.5">
                    <p className="text-accent font-semibold">3. ERC-4337 UserOp Sponsored</p>
                    <p className="text-muted mt-0.5">User paid ₹0.00 · SponsorPaymaster covered gas</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </motion.div>
      </section>

      {/* Architecture Pillars */}
      <section className="max-w-6xl mx-auto px-6 pb-20 grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          {
            icon: Layers,
            title: "Double-Entry Ledger",
            desc: "Append-only BigInt journals with row-locked balance reservations preventing double-spends.",
          },
          {
            icon: FileText,
            title: "Dual-Rail Escrow",
            desc: "Stripe-grade public invoice checkout settling via UPI auto-webhooks or direct Sepolia USDC.",
          },
          {
            icon: Bot,
            title: "Bounded AI Agents",
            desc: "On-chain ERC-20 per-tx and 24h rolling session-key caps enforced inside InvisibleAccount.sol.",
          },
          {
            icon: ShieldCheck,
            title: "Proof of Solvency",
            desc: "Continuous on-chain vault vs. ledger liability reconciliation plus circuit breakers in /ops.",
          },
        ].map((p) => {
          const Icon = p.icon;
          return (
            <div key={p.title} className="rounded-xl border border-line bg-surface p-5 space-y-2">
              <Icon className="h-5 w-5 text-accent" />
              <h3 className="text-sm font-semibold">{p.title}</h3>
              <p className="text-xs text-muted leading-relaxed">{p.desc}</p>
            </div>
          );
        })}
      </section>
    </div>
  );
}
