"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Award, ExternalLink, Lock } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";

export default function CredentialsPage() {
  const { overview, refreshOverview } = useAuth();
  const [busy, setBusy] = useState(false);

  const claim = async (credentialType: string) => {
    setBusy(true);
    try {
      await apiFetch("/api/credentials/claim", {
        method: "POST",
        body: JSON.stringify({ credentialType }),
      });
      toast.success("Soulbound ERC-5192 credential issued gaslessly!");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Verifiable Credentials</h1>
            <p className="text-xs text-muted mt-1">
              ERC-5192 Soulbound NFTs signed via EIP-712 (nonce + deadline + chainId bound) — non-transferable and gasless to claim.
            </p>
          </div>
          <button
            disabled={busy}
            onClick={() => claim("FOUNDER_PASS")}
            className="rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition"
          >
            Claim Founder Pass (₹0 Gas)
          </button>
        </div>

        <div className="grid sm:grid-cols-2 gap-4">
          {(overview?.credentials || []).map((c: any) => (
            <div
              key={c.id}
              className="rounded-2xl border border-line bg-surface p-5 space-y-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="h-10 w-10 rounded-xl bg-accent-dim border border-accent/25 text-accent flex items-center justify-center">
                  <Award className="h-5 w-5" />
                </div>
                <span className="inline-flex items-center gap-1 rounded-full bg-elevated border border-line px-2 py-0.5 text-[10px] font-mono text-muted">
                  <Lock className="h-3 w-3" /> ERC-5192 #{c.tokenId}
                </span>
              </div>
              <div>
                <h3 className="text-sm font-semibold">{c.title}</h3>
                <p className="text-xs text-muted mt-1 leading-relaxed">{c.description}</p>
              </div>
              <Link
                href={`/verify/${c.tokenId}`}
                className="inline-flex items-center gap-1.5 text-xs text-accent hover:underline"
              >
                Public Verification Page <ExternalLink className="h-3.5 w-3.5" />
              </Link>
            </div>
          ))}
        </div>
      </div>
    </AppShell>
  );
}
