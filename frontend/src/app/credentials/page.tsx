"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  Award,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/context/AuthContext";
import { apiFetch } from "@/lib/api";
import { shortHash } from "@/lib/format";

const CREDENTIAL_CATALOG = [
  {
    type: "VERIFIED_FREELANCER",
    title: "Verified Global Freelancer",
    description:
      "EIP-712 issued Soulbound identity credential proving clean settlement history.",
    tag: "Identity",
  },
  {
    type: "FOUNDER_PASS",
    title: "Invisible Web3 Founder Pass",
    description:
      "ERC-5192 commemorative badge minted gaslessly through SponsorPaymaster.",
    tag: "Commemorative",
  },
  {
    type: "TEN_SETTLED_INVOICES",
    title: "Trusted Escrow Builder",
    description:
      "Reputation attestation bound permanently to your ERC-4337 smart account.",
    tag: "Reputation",
  },
] as const;

export default function CredentialsPage() {
  const { overview, refreshOverview } = useAuth();
  const [busyType, setBusyType] = useState<string | null>(null);
  const [copiedType, setCopiedType] = useState<string | null>(null);
  const [expandedSigs, setExpandedSigs] = useState<Record<string, boolean>>({});

  const issuedList: any[] = overview?.credentials || [];
  const issuedByType = new Map<string, any>();
  for (const c of issuedList) {
    if (!issuedByType.has(c.credentialType)) {
      issuedByType.set(c.credentialType, c);
    }
  }

  const claim = async (credentialType: string) => {
    setBusyType(credentialType);
    try {
      await apiFetch("/api/credentials/claim", {
        method: "POST",
        body: JSON.stringify({ credentialType }),
      });
      toast.success("Soulbound ERC-5192 credential issued gaslessly!");
      await refreshOverview();
    } catch (err: any) {
      toast.error(err.message || "Could not claim credential");
    } finally {
      setBusyType(null);
    }
  };

  const copyVerifyLink = async (tokenId: number | string, type: string) => {
    const url = `${window.location.origin}/verify/${tokenId}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedType(type);
      toast.success("Public verification URL copied!");
      setTimeout(() => setCopiedType(null), 1800);
    } catch {
      toast.error("Could not copy link");
    }
  };

  const toggleSig = (type: string) => {
    setExpandedSigs((prev) => ({ ...prev, [type]: !prev[type] }));
  };

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Verifiable Credentials</h1>
            <p className="text-xs text-muted mt-1">
              ERC-5192 Soulbound NFTs signed via EIP-712 (nonce + deadline + chainId bound) —
              non-transferable and gasless to claim.
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-[11px] font-mono text-muted w-fit tabular-nums">
            <CheckCircle2 className="h-3.5 w-3.5 text-accent" />
            {issuedByType.size} / {CREDENTIAL_CATALOG.length} Claimed
          </span>
        </div>

        <div className="grid md:grid-cols-3 gap-4">
          {CREDENTIAL_CATALOG.map((item) => {
            const cred = issuedByType.get(item.type);
            const claimed = Boolean(cred);
            const sigOpen = Boolean(expandedSigs[item.type]);

            return (
              <div
                key={item.type}
                className={`rounded-2xl border p-5 flex flex-col justify-between gap-4 transition ${
                  claimed
                    ? "border-accent/35 bg-surface"
                    : "border-line bg-surface/70 hover:border-line"
                }`}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div
                      className={`h-10 w-10 rounded-xl flex items-center justify-center border shrink-0 ${
                        claimed
                          ? "bg-accent-dim border-accent/30 text-accent"
                          : "bg-elevated border-line text-muted"
                      }`}
                    >
                      <Award className="h-5 w-5" />
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-mono border ${
                        claimed
                          ? "bg-accent-dim border-accent/30 text-accent"
                          : "bg-elevated border-line text-muted"
                      }`}
                    >
                      {claimed ? (
                        <>
                          <Lock className="h-2.5 w-2.5" />
                          Claimed · #{cred.tokenId}
                        </>
                      ) : (
                        <>Unclaimed · {item.tag}</>
                      )}
                    </span>
                  </div>

                  <div>
                    <h3 className="text-sm font-semibold">{item.title}</h3>
                    <p className="text-xs text-muted mt-1 leading-relaxed">{item.description}</p>
                  </div>

                  {claimed && (
                    <div className="rounded-xl border border-line bg-canvas/80 overflow-hidden">
                      <button
                        type="button"
                        onClick={() => toggleSig(item.type)}
                        className="w-full px-3 py-2 flex items-center justify-between text-[11px] font-mono text-muted hover:text-ink transition"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <KeyRound className="h-3 w-3 text-accent" />
                          EIP-712 Issuer Signature
                        </span>
                        {sigOpen ? (
                          <ChevronUp className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                      </button>
                      {sigOpen && (
                        <div className="px-3 pb-3 pt-1 border-t border-line/60 space-y-1.5 text-[10px] font-mono">
                          <div className="flex justify-between gap-2">
                            <span className="text-muted">Type</span>
                            <span className="text-ink truncate">{cred.credentialType}</span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-muted">Nonce</span>
                            <span className="text-ink tabular-nums">{String(cred.nonce)}</span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-muted">Mint Tx</span>
                            <span className="text-ink">{shortHash(cred.mintTxHash)}</span>
                          </div>
                          <div className="pt-1">
                            <span className="text-muted block mb-1">Signature Payload</span>
                            <pre className="rounded bg-surface border border-line/70 p-2 text-[10px] text-accent break-all whitespace-pre-wrap">
                              {cred.issuerSignature || "Signature unavailable"}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {claimed ? (
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      onClick={() => copyVerifyLink(cred.tokenId, item.type)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-elevated px-3 py-2 text-xs font-medium hover:border-accent/50 transition"
                    >
                      {copiedType === item.type ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-accent" /> Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" /> Copy Link
                        </>
                      )}
                    </button>
                    <Link
                      href={`/verify/${cred.tokenId}`}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-accent/30 bg-accent-dim px-3 py-2 text-xs font-medium text-accent hover:bg-accent/20 transition"
                    >
                      Verify <ExternalLink className="h-3.5 w-3.5" />
                    </Link>
                  </div>
                ) : (
                  <button
                    disabled={busyType === item.type}
                    onClick={() => claim(item.type)}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {busyType === item.type ? "Signing & Minting…" : "Claim Badge (₹0 Gas)"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </AppShell>
  );
}
