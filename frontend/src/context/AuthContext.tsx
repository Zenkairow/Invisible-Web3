"use client";

import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { API_BASE, apiFetch, getAccessToken, setAccessToken } from "@/lib/api";

export interface UserProfile {
  id: string;
  email: string;
  fullName: string;
  handle: string;
  upiVpa?: string | null;
  role: "USER" | "OPS_ADMIN";
  isSandbox: boolean;
  sandboxWorkspaceId?: string | null;
  smartWalletAddress: string;
}

export interface DashboardOverview {
  user: UserProfile;
  fxRateInrPerUsdc: number;
  fxMeta?: {
    source: "live" | "fallback";
    updatedAt: string;
    inrPerEth: number;
  };
  balances: {
    availableUsdc: string;
    pendingUsdc: string;
    withdrawalHoldUsdc: string;
    escrowHoldUsdc: string;
    availableUsdcFormatted: string;
    pendingUsdcFormatted: string;
    withdrawalHoldUsdcFormatted: string;
    availableInrFormatted: string;
  };
  intents: any[];
  invoices: any[];
  agents: any[];
  credentials: any[];
  personas: Array<{ id: string; fullName: string; handle: string; email: string }>;
  railMode: string;
  usdcMode: string;
  chainId: number;
}

interface AuthContextValue {
  user: UserProfile | null;
  overview: DashboardOverview | null;
  loading: boolean;
  xrayOpen: boolean;
  xrayIntentId: string | null;
  setXrayOpen: (open: boolean) => void;
  openXRay: (intentId?: string | null) => void;
  refreshOverview: () => Promise<void>;
  launchSandbox: () => Promise<{ sampleInvoiceSlug?: string }>;
  resetSandbox: () => Promise<{ sampleInvoiceSlug?: string }>;
  switchPersona: (targetUserId: string) => Promise<void>;
  setSession: (token: string, user: UserProfile) => void;
  logout: () => Promise<void>;
  lastSseEvent: { type: string; data: any; ts: number } | null;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [xrayOpen, setXrayOpen] = useState(false);
  const [xrayIntentId, setXrayIntentId] = useState<string | null>(null);
  const [lastSseEvent, setLastSseEvent] = useState<{ type: string; data: any; ts: number } | null>(
    null
  );

  const refreshOverview = useCallback(async () => {
    const token = getAccessToken();
    if (!token) {
      setLoading(false);
      return;
    }
    try {
      const data = await apiFetch<DashboardOverview>("/api/dashboard/overview");
      setOverview(data);
      setUser(data.user);
      setXrayIntentId((prev) => prev || data.intents?.[0]?.id || null);
    } catch {
      setAccessToken(null);
      setUser(null);
      setOverview(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      void refreshOverview();
    }, 0);
    return () => clearTimeout(t);
  }, [refreshOverview]);

  // Single unified SSE stream (zero polling!)
  useEffect(() => {
    const token = getAccessToken();
    if (!user || !token) return;
    const url = `${API_BASE}/api/events?token=${encodeURIComponent(token)}`;
    const es = new EventSource(url, { withCredentials: true });

    const handle = (type: string) => (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data);
        setLastSseEvent({ type, data: parsed, ts: Date.now() });
        if (
          type === "intent.updated" ||
          type === "ledger.updated" ||
          type === "invoice.updated"
        ) {
          refreshOverview();
        }
      } catch {
        // ignore malformed frame
      }
    };

    const events = [
      "intent.updated",
      "xray.trace",
      "ledger.updated",
      "invoice.updated",
      "ops.solvency",
      "ops.exception",
    ];
    events.forEach((t) => es.addEventListener(t, handle(t)));
    return () => es.close();
  }, [user, refreshOverview]);

  const setSession = useCallback((token: string, nextUser: UserProfile) => {
    setAccessToken(token);
    setUser(nextUser);
    setLoading(false);
  }, []);

  const launchSandbox = useCallback(async () => {
    const res = await apiFetch<any>("/api/auth/sandbox", { method: "POST" });
    setAccessToken(res.accessToken);
    setUser(res.user);
    await refreshOverview();
    return { sampleInvoiceSlug: res.sampleInvoiceSlug };
  }, [refreshOverview]);

  const resetSandbox = useCallback(async () => {
    const res = await apiFetch<any>("/api/auth/sandbox/reset", { method: "POST" });
    setAccessToken(res.accessToken);
    setUser(res.user);
    setXrayIntentId(null);
    setXrayOpen(false);
    await refreshOverview();
    return { sampleInvoiceSlug: res.sampleInvoiceSlug };
  }, [refreshOverview]);

  const switchPersona = useCallback(
    async (targetUserId: string) => {
      const res = await apiFetch<any>("/api/auth/sandbox/switch", {
        method: "POST",
        body: JSON.stringify({ targetUserId }),
      });
      setAccessToken(res.accessToken);
      setUser(res.user);
      setXrayIntentId(null);
      await refreshOverview();
    },
    [refreshOverview]
  );

  const logout = useCallback(async () => {
    await apiFetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    setAccessToken(null);
    setUser(null);
    setOverview(null);
    setXrayOpen(false);
    setXrayIntentId(null);
  }, []);

  const openXRay = useCallback((intentId?: string | null) => {
    if (intentId) setXrayIntentId(intentId);
    setXrayOpen(true);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        overview,
        loading,
        xrayOpen,
        xrayIntentId,
        setXrayOpen,
        openXRay,
        refreshOverview,
        launchSandbox,
        resetSandbox,
        switchPersona,
        setSession,
        logout,
        lastSseEvent,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
