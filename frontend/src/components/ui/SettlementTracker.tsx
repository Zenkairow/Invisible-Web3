"use client";

import React from "react";
import { motion } from "framer-motion";
import { AlertTriangle, Check, RotateCcw } from "lucide-react";

const IN_FLIGHT_STATUSES = new Set([
  "INITIATED",
  "FIAT_PENDING",
  "FIAT_SETTLED",
  "ONCHAIN_PENDING",
  "ONCHAIN_CONFIRMED",
  "COMPENSATING",
  "NEEDS_REVIEW",
]);

export function shouldShowSettlementTracker(status: string): boolean {
  return IN_FLIGHT_STATUSES.has(status) || status === "REFUNDED";
}

function getStepState(status: string): {
  currentIndex: number;
  terminalLabel: string;
  variant: "normal" | "refund" | "warn";
} {
  switch (status) {
    case "INITIATED":
      return { currentIndex: 0, terminalLabel: "Settled", variant: "normal" };
    case "FIAT_PENDING":
      return { currentIndex: 1, terminalLabel: "Settled", variant: "normal" };
    case "NEEDS_REVIEW":
      return { currentIndex: 1, terminalLabel: "Settled", variant: "warn" };
    case "FIAT_SETTLED":
    case "ONCHAIN_PENDING":
      return { currentIndex: 2, terminalLabel: "Settled", variant: "normal" };
    case "ONCHAIN_CONFIRMED":
      return { currentIndex: 3, terminalLabel: "Settled", variant: "normal" };
    case "COMPENSATING":
      return { currentIndex: 2, terminalLabel: "Auto-Refunded", variant: "refund" };
    case "REFUNDED":
      return { currentIndex: 4, terminalLabel: "Auto-Refunded", variant: "refund" };
    case "SETTLED":
      return { currentIndex: 4, terminalLabel: "Settled", variant: "normal" };
    default:
      return { currentIndex: 0, terminalLabel: "Settled", variant: "normal" };
  }
}

export function SettlementTracker({ status }: { status: string }) {
  const { currentIndex, terminalLabel, variant } = getStepState(status);
  const steps = ["Initiated", "Bank Verified", "On-Chain", terminalLabel];

  return (
    <div className="mt-2.5 pt-2.5 border-t border-line/60">
      <div className="grid grid-cols-4 gap-2">
        {steps.map((label, idx) => {
          const completed = idx < currentIndex || (idx === 3 && currentIndex >= 4);
          const active = idx === currentIndex && currentIndex < 4;
          const isWarn = active && variant === "warn";
          const isRefund = variant === "refund" && idx >= 2;

          return (
            <div key={label} className="space-y-1.5">
              <div className="flex items-center gap-1.5">
                <span
                  className={`h-4 w-4 rounded-full flex items-center justify-center shrink-0 text-[9px] border transition ${
                    completed
                      ? isRefund
                        ? "bg-sky-500/20 border-sky-400 text-sky-300"
                        : "bg-accent/20 border-accent text-accent"
                      : isWarn
                      ? "bg-warn/20 border-warn text-warn"
                      : active
                      ? isRefund
                        ? "bg-sky-500/15 border-sky-400 text-sky-300"
                        : "bg-accent-dim border-accent text-accent"
                      : "bg-canvas border-line text-muted"
                  }`}
                >
                  {completed ? (
                    isRefund && idx === 3 ? (
                      <RotateCcw className="h-2.5 w-2.5" />
                    ) : (
                      <Check className="h-2.5 w-2.5" />
                    )
                  ) : isWarn ? (
                    <AlertTriangle className="h-2.5 w-2.5" />
                  ) : active ? (
                    <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />
                  ) : (
                    idx + 1
                  )}
                </span>
                <div className="h-1 flex-1 rounded-full bg-canvas overflow-hidden">
                  <motion.div
                    initial={{ width: 0 }}
                    animate={{
                      width: completed ? "100%" : active ? "60%" : "0%",
                    }}
                    transition={{ duration: 0.45, ease: "easeOut" }}
                    className={`h-full rounded-full ${
                      isWarn
                        ? "bg-warn"
                        : isRefund
                        ? "bg-sky-400"
                        : "bg-accent"
                    }`}
                  />
                </div>
              </div>
              <p
                className={`text-[10px] font-mono truncate ${
                  completed
                    ? isRefund
                      ? "text-sky-300"
                      : "text-accent"
                    : isWarn
                    ? "text-warn"
                    : active
                    ? "text-ink"
                    : "text-muted"
                }`}
              >
                {label}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
