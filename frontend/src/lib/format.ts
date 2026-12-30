export function formatInrFromPaisa(paisa?: string | number | bigint | null): string {
  if (paisa === null || paisa === undefined) return "₹0.00";
  const val = Number(paisa) / 100;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val);
}

export function formatUsdcFromAtomic(atomic?: string | number | bigint | null): string {
  if (atomic === null || atomic === undefined) return "$0.00";
  const val = Number(atomic) / 1_000_000;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val);
}

export function shortAddr(addr?: string | null): string {
  if (!addr) return "—";
  if (addr.length < 14) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function shortHash(hash?: string | null): string {
  if (!hash) return "—";
  if (hash.length < 16) return hash;
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`;
}

export function relativeTime(iso?: string | null): string {
  if (!iso) return "";
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 10) return "just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(iso).toLocaleDateString("en-IN", { month: "short", day: "numeric" });
}

export const STATUS_META: Record<
  string,
  { label: string; className: string; dot: string }
> = {
  INITIATED: {
    label: "Awaiting Payment",
    className: "bg-slate-800/80 text-slate-200 border-slate-700",
    dot: "bg-slate-400",
  },
  FIAT_PENDING: {
    label: "Verifying Bank",
    className: "bg-warn/10 text-warn border-warn/30",
    dot: "bg-warn animate-pulse",
  },
  FIAT_SETTLED: {
    label: "Bank Settled",
    className: "bg-accent/10 text-accent border-accent/30",
    dot: "bg-accent animate-pulse",
  },
  ONCHAIN_PENDING: {
    label: "Settling",
    className: "bg-sky-500/10 text-sky-300 border-sky-500/30",
    dot: "bg-sky-400 animate-pulse",
  },
  ONCHAIN_CONFIRMED: {
    label: "Confirmed",
    className: "bg-accent/10 text-accent border-accent/30",
    dot: "bg-accent animate-pulse",
  },
  SETTLED: {
    label: "Settled",
    className: "bg-accent/15 text-accent border-accent/35",
    dot: "bg-accent",
  },
  COMPENSATING: {
    label: "Auto-Refunding",
    className: "bg-warn/15 text-warn border-warn/35",
    dot: "bg-warn animate-pulse",
  },
  REFUNDED: {
    label: "Auto-Refunded",
    className: "bg-sky-500/10 text-sky-300 border-sky-500/30",
    dot: "bg-sky-400",
  },
  FAILED: {
    label: "Blocked",
    className: "bg-danger/10 text-danger border-danger/30",
    dot: "bg-danger",
  },
  NEEDS_REVIEW: {
    label: "Ops Review",
    className: "bg-warn/15 text-warn border-warn/35",
    dot: "bg-warn",
  },
  OPEN: {
    label: "Open",
    className: "bg-slate-800 text-slate-200 border-slate-700",
    dot: "bg-slate-400",
  },
  FUNDED: {
    label: "Escrowed",
    className: "bg-sky-500/10 text-sky-300 border-sky-500/30",
    dot: "bg-sky-400",
  },
  DELIVERED: {
    label: "Delivered",
    className: "bg-warn/10 text-warn border-warn/30",
    dot: "bg-warn",
  },
  RELEASED: {
    label: "Released",
    className: "bg-accent/15 text-accent border-accent/35",
    dot: "bg-accent",
  },
  DISPUTED: {
    label: "Disputed",
    className: "bg-danger/10 text-danger border-danger/30",
    dot: "bg-danger",
  },
};

export function explorerTxUrl(txHash?: string | null): string | null {
  if (!txHash) return null;
  const base = process.env.NEXT_PUBLIC_EXPLORER_URL || "https://sepolia.etherscan.io";
  return `${base}/tx/${txHash}`;
}

export function explorerAddressUrl(address?: string | null): string | null {
  if (!address) return null;
  const base = process.env.NEXT_PUBLIC_EXPLORER_URL || "https://sepolia.etherscan.io";
  return `${base}/address/${address}`;
}
