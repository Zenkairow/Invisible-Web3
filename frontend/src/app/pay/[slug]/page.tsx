"use client";

import React, { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { CheckCircle2, ExternalLink, Lock, QrCode, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { API_BASE, apiFetch, newIdempotencyKey } from "@/lib/api";
import {
  explorerTxUrl,
  formatInrFromPaisa,
  formatUsdcFromAtomic,
} from "@/lib/format";
import { StatusPill } from "@/components/ui/StatusPill";

export default function PublicInvoicePayPage() {
  const params = useParams<{ slug: string }>();
  const [data, setData] = useState<any>(null);
  const [qr, setQr] = useState<{ intentId: string; qrSvg: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const res = await fetch(`${API_BASE}/api/public/invoices/${params.slug}`);
    if (res.ok) setData(await res.json());
  };

  useEffect(() => {
    load();
    const id = setInterval(load, 2500);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.slug]);

  const startUpiPay = async () => {
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/api/public/invoices/${params.slug}/pay-upi`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": newIdempotencyKey("pubinv"),
        },
        body: JSON.stringify({ chaosMode: "NORMAL" }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setQr({ intentId: json.intent.id, qrSvg: json.qrSvg });
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const simulatePay = async () => {
    if (!qr) return;
    setBusy(true);
    try {
      await apiFetch(`/api/sandbox/intents/${qr.intentId}/simulate-pay`, {
        method: "POST",
        body: JSON.stringify({ chaosMode: "NORMAL" }),
      });
      toast.success("UPI payment sent — escrow funding automatically!");
      setQr(null);
      setTimeout(load, 1800);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (!data?.invoice) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center text-muted text-sm">
        Loading escrow checkout…
      </div>
    );
  }

  const inv = data.invoice;
  const txUrl = explorerTxUrl(inv.fundedTxHash || inv.releasedTxHash);

  return (
    <div className="min-h-screen bg-canvas text-ink flex items-center justify-center p-6">
      <div className="max-w-lg w-full rounded-2xl border border-line bg-surface overflow-hidden shadow-2xl">
        <div className="px-6 py-4 border-b border-line bg-elevated/60 flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-medium">
            <ShieldCheck className="h-4 w-4 text-accent" />
            Protected by Invisible Web3 Escrow
          </div>
          <StatusPill status={inv.status} />
        </div>

        <div className="p-6 space-y-6">
          <div>
            <p className="text-xs text-muted">Invoice for {inv.clientName}</p>
            <h1 className="text-xl font-semibold mt-1">{inv.title}</h1>
            <p className="text-xs text-muted mt-1 leading-relaxed">{inv.description}</p>
          </div>

          <div className="rounded-xl bg-canvas border border-line p-4 flex items-center justify-between">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted">Amount Due</p>
              <p className="text-3xl font-mono font-semibold tabular-nums mt-0.5">
                {formatUsdcFromAtomic(inv.amountUsdc)}
              </p>
              {inv.amountInrQuote && (
                <p className="text-xs font-mono text-muted mt-0.5">
                  INR Equivalent: {formatInrFromPaisa(inv.amountInrQuote)}
                </p>
              )}
            </div>
            <div className="text-right text-[11px] text-muted">
              <p>To</p>
              <p className="font-semibold text-ink">{inv.payeeUser.fullName}</p>
              <p className="font-mono">@{inv.payeeUser.handle}</p>
            </div>
          </div>

          {inv.status === "OPEN" && !qr && (
            <button
              onClick={startUpiPay}
              disabled={busy}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-accent py-3 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
            >
              <Lock className="h-4 w-4" />
              {busy ? "Preparing checkout…" : "Pay into Escrow via UPI (Auto-Settled)"}
            </button>
          )}

          {inv.status === "OPEN" && qr && (
            <div className="space-y-4 text-center">
              <div
                className="mx-auto w-fit rounded-xl bg-white p-3"
                dangerouslySetInnerHTML={{ __html: qr.qrSvg }}
              />
              <button
                onClick={simulatePay}
                disabled={busy}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-accent py-3 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
              >
                <QrCode className="h-4 w-4" />
                {busy ? "Settling escrow…" : "Simulate Client UPI Pay"}
              </button>
            </div>
          )}

          {inv.status !== "OPEN" && (
            <div className="rounded-xl border border-accent/30 bg-accent-dim p-4 space-y-2 text-center">
              <CheckCircle2 className="h-6 w-6 text-accent mx-auto" />
              <p className="text-sm font-semibold">
                {inv.status === "RELEASED"
                  ? "Invoice Settled & Paid Out"
                  : "Funds Locked Safely in InvoiceEscrow.sol"}
              </p>
              {txUrl && (
                <a
                  href={txUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs text-accent hover:underline"
                >
                  Verify proof on Sepolia Etherscan <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          )}

          <div className="text-center">
            <Link href="/invoices" className="text-xs text-muted hover:text-ink">
              ← Return to Dashboard
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
