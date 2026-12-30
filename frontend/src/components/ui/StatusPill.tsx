"use client";

import React from "react";
import { STATUS_META } from "@/lib/format";

export function StatusPill({ status }: { status: string }) {
  const meta = STATUS_META[status] || {
    label: status,
    className: "bg-elevated text-muted border-line",
    dot: "bg-muted",
  };
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${meta.className}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
      {meta.label}
    </span>
  );
}
