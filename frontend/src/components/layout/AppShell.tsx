"use client";

import React, { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Activity,
  Bot,
  Code2,
  FileText,
  Home,
  LogOut,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  User,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/context/AuthContext";
import { XRayDrawer } from "@/components/xray/XRayDrawer";
import { shortAddr } from "@/lib/format";

const NAV_ITEMS = [
  { href: "/home", label: "Home", icon: Home },
  { href: "/invoices", label: "Invoices", icon: FileText },
  { href: "/agents", label: "AI Agents", icon: Bot },
  { href: "/credentials", label: "Credentials", icon: ShieldCheck },
  { href: "/ops", label: "Ops Console", icon: Activity },
  { href: "/profile", label: "Profile", icon: User },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const {
    user,
    overview,
    loading,
    xrayOpen,
    setXrayOpen,
    switchPersona,
    resetSandbox,
    logout,
  } = useAuth();
  const [resetting, setResetting] = useState(false);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas text-muted text-sm">
        Loading workspace…
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas p-6">
        <div className="max-w-sm w-full rounded-2xl border border-line bg-surface p-6 text-center space-y-4">
          <p className="text-sm font-semibold">Sign in to continue</p>
          <p className="text-xs text-muted">
            Launch an instant zero-signup founder sandbox or sign in with your email.
          </p>
          <Link
            href="/auth"
            className="inline-flex w-full justify-center rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-canvas hover:bg-accent-hover transition"
          >
            Go to Sign In
          </Link>
        </div>
      </div>
    );
  }

  const handleSwitch = async (targetUserId: string) => {
    try {
      await switchPersona(targetUserId);
      toast.success("Switched sandbox persona");
    } catch (e: any) {
      toast.error(e.message || "Could not switch persona");
    }
  };

  const handleResetDemo = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await resetSandbox();
      toast.success("Demo workspace reset to fresh seeded state");
    } catch (e: any) {
      toast.error(e.message || "Could not reset sandbox workspace");
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="min-h-screen bg-canvas text-ink flex">
      {/* Sidebar */}
      <aside className="hidden md:flex w-60 shrink-0 flex-col border-r border-line bg-surface/60">
        <div className="px-5 py-5 border-b border-line flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-accent text-canvas flex items-center justify-center font-bold text-sm">
            IW
          </div>
          <div>
            <p className="text-sm font-semibold tracking-tight leading-none">Invisible Web3</p>
            <p className="text-[10px] text-muted mt-1">Payments OS v2</p>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = pathname === item.href || pathname.startsWith(item.href + "/");
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition ${
                  active
                    ? "bg-elevated text-ink border border-line"
                    : "text-muted hover:text-ink hover:bg-elevated/50 border border-transparent"
                }`}
              >
                <Icon className={`h-4 w-4 ${active ? "text-accent" : ""}`} />
                {item.label}
              </Link>
            );
          })}
        </nav>

        {/* User footer */}
        <div className="p-3 border-t border-line space-y-2">
          <div className="rounded-lg bg-elevated/60 border border-line p-3">
            <p className="text-xs font-semibold truncate">{user.fullName}</p>
            <p className="text-[11px] font-mono text-muted truncate">@{user.handle}</p>
            {xrayOpen && (
              <p className="text-[10px] font-mono text-accent mt-1">
                AA: {shortAddr(user.smartWalletAddress)}
              </p>
            )}
          </div>
          <button
            onClick={async () => {
              await logout();
              router.push("/");
            }}
            className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-xs text-muted hover:text-ink hover:bg-elevated transition"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top bar */}
        <header className="sticky top-0 z-30 h-14 border-b border-line bg-canvas/85 backdrop-blur-md px-4 md:px-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Link href="/home" className="md:hidden font-bold text-sm text-accent shrink-0">
              IW3
            </Link>
            {user.isSandbox && overview?.personas && overview.personas.length > 1 && (
              <div className="flex items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px]">
                <Users className="h-3 w-3 text-accent shrink-0" />
                <span className="hidden sm:inline text-muted">Demo Persona:</span>
                <select
                  value={user.id}
                  onChange={(e) => handleSwitch(e.target.value)}
                  className="bg-transparent text-ink font-medium focus:outline-none cursor-pointer"
                >
                  {overview.personas.map((p) => (
                    <option key={p.id} value={p.id} className="bg-surface text-ink">
                      {p.fullName}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {user.isSandbox && (
              <>
                <span className="hidden lg:inline-flex items-center gap-1 rounded-full bg-accent-dim border border-accent/25 px-2.5 py-0.5 text-[10px] font-medium text-accent shrink-0">
                  <Sparkles className="h-3 w-3" /> Automated Sandbox Rail
                </span>
                <button
                  type="button"
                  onClick={handleResetDemo}
                  disabled={resetting}
                  title="Reset isolated sandbox workspace back to fresh seeded state"
                  className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-muted hover:text-ink hover:border-accent/50 transition disabled:opacity-60 shrink-0"
                >
                  <RotateCcw className={`h-3 w-3 ${resetting ? "animate-spin text-accent" : ""}`} />
                  <span className="hidden sm:inline">{resetting ? "Resetting…" : "Reset Demo"}</span>
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {overview?.balances && (
              <div className="hidden sm:flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-1 text-xs">
                <span className="text-muted">Balance</span>
                <span className="font-mono font-semibold tabular-nums">
                  ₹{overview.balances.availableInrFormatted}
                </span>
              </div>
            )}
            <button
              onClick={() => setXrayOpen(!xrayOpen)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                xrayOpen
                  ? "border-accent bg-accent text-canvas"
                  : "border-line bg-surface text-ink hover:border-accent/50 hover:text-accent"
              }`}
            >
              <Code2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">X-Ray</span>
            </button>
          </div>
        </header>

        {/* Mobile nav */}
        <nav className="md:hidden flex overflow-x-auto border-b border-line bg-surface px-2 py-1.5 gap-1">
          {NAV_ITEMS.map((item) => {
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`rounded-md px-3 py-1 text-xs whitespace-nowrap ${
                  active ? "bg-elevated text-accent font-medium" : "text-muted"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        <main className="flex-1 p-4 md:p-8 max-w-6xl w-full mx-auto">{children}</main>
      </div>

      <XRayDrawer />
    </div>
  );
}
