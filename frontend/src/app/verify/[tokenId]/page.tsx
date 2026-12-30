"use client";

import React, { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { CheckCircle2, Lock, ShieldAlert } from "lucide-react";
import { API_BASE } from "@/lib/api";
import { shortAddr } from "@/lib/format";

export default function VerifyCredentialPage() {
  const params = useParams<{ tokenId: string }>();
  const [data, setData] = useState<any>(null);

  useEffect(() => {
    fetch(`${API_BASE}/api/public/credentials/${params.tokenId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setData)
      .catch(() => {});
  }, [params.tokenId]);

  if (!data?.credential) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center text-muted text-sm">
        Verifying on-chain credential…
      </div>
    );
  }

  const c = data.credential;
  return (
    <div className="min-h-screen bg-canvas text-ink flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-2xl border border-line bg-surface p-6 space-y-5 text-center">
        {data.valid ? (
          <CheckCircle2 className="h-10 w-10 text-accent mx-auto" />
        ) : (
          <ShieldAlert className="h-10 w-10 text-danger mx-auto" />
        )}
        <div>
          <span className="inline-flex items-center gap-1 rounded-full border border-line bg-elevated px-2.5 py-0.5 text-[10px] font-mono text-muted">
            <Lock className="h-3 w-3" /> {data.standard} · Token #{c.tokenId}
          </span>
          <h1 className="text-xl font-semibold mt-3">{c.title}</h1>
          <p className="text-xs text-muted mt-1">{c.description}</p>
        </div>
        <div className="rounded-xl border border-line bg-canvas p-4 text-left space-y-2 text-xs font-mono">
          <div className="flex justify-between">
            <span className="text-muted">Holder</span>
            <span>{c.user.fullName}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted">Smart Wallet</span>
            <span>{shortAddr(c.user.smartWalletAddress)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted">Status</span>
            <span className={data.valid ? "text-accent" : "text-danger"}>
              {data.valid ? "VALID & SOULBOUND" : "REVOKED"}
            </span>
          </div>
        </div>
        <Link href="/" className="text-xs text-muted hover:text-ink inline-block">
          ← Back to Invisible Web3
        </Link>
      </div>
    </div>
  );
}
