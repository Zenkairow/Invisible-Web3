"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Mail, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";

export default function AuthPage() {
  const router = useRouter();
  const { launchSandbox, setSession, refreshOverview } = useAuth();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [step, setStep] = useState<1 | 2>(1);
  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);

  const handleSandbox = async () => {
    setBusy(true);
    try {
      await launchSandbox();
      toast.success("Sandbox workspace launched");
      router.push("/home");
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleStep1 = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === "signup") {
        await apiFetch("/api/auth/signup", {
          method: "POST",
          body: JSON.stringify({ email, fullName, password }),
        });
      } else {
        await apiFetch("/api/auth/login-step1", {
          method: "POST",
          body: JSON.stringify({ email, password }),
        });
      }
      toast.success("6-digit verification code sent to your email.");
      setStep(2);
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleStep2 = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const path = mode === "signup" ? "/api/auth/signup/verify" : "/api/auth/login";
      const payload =
        mode === "signup" ? { email, otp } : { email, password, otp };
      const res = await apiFetch<any>(path, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setSession(res.accessToken, res.user);
      await refreshOverview();
      toast.success("Signed in");
      router.push("/home");
    } catch (err: any) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-canvas flex items-center justify-center p-6">
      <div className="w-full max-w-md space-y-6">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-ink transition"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to overview
        </Link>

        {/* Zero-wait founder CTA */}
        <div className="rounded-2xl border border-accent/30 bg-accent-dim p-5 space-y-3">
          <div className="flex items-center gap-2 text-accent text-xs font-semibold">
            <Sparkles className="h-4 w-4" /> Evaluating as a founder?
          </div>
          <p className="text-xs text-ink/90 leading-relaxed">
            Skip email signup and explore an isolated, pre-seeded workspace with live automated
            webhook settlements, sample invoice checkout, and an active AI agent session key.
          </p>
          <button
            onClick={handleSandbox}
            disabled={busy}
            className="w-full rounded-lg bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-60"
          >
            Launch Instant Founder Sandbox
          </button>
        </div>

        {/* Standard Email + Argon2id + OTP Auth */}
        <div className="rounded-2xl border border-line bg-surface p-6 space-y-5">
          <div className="flex items-center justify-between">
            <h1 className="text-lg font-semibold">
              {mode === "login" ? "Sign in" : "Create account"}
            </h1>
            <button
              onClick={() => {
                setMode(mode === "login" ? "signup" : "login");
                setStep(1);
              }}
              className="text-xs text-accent hover:underline"
            >
              {mode === "login" ? "Need an account?" : "Already have one?"}
            </button>
          </div>

          {step === 1 ? (
            <form onSubmit={handleStep1} className="space-y-3.5">
              {mode === "signup" && (
                <div>
                  <label className="text-xs text-muted block mb-1">Full Name</label>
                  <input
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                    placeholder="Aarav Sharma"
                  />
                </div>
              )}
              <div>
                <label className="text-xs text-muted block mb-1">Email</label>
                <input
                  required
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  placeholder="you@company.com"
                />
              </div>
              <div>
                <label className="text-xs text-muted block mb-1">Password</label>
                <input
                  required
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  placeholder="Min 8 chars, upper, lower, number, symbol"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="w-full rounded-lg border border-line bg-elevated py-2.5 text-sm font-medium hover:border-accent/50 transition disabled:opacity-60"
              >
                {busy ? "Sending code…" : "Continue with Email OTP"}
              </button>
            </form>
          ) : (
            <form onSubmit={handleStep2} className="space-y-3.5">
              <div className="flex items-center gap-2 text-xs text-muted bg-canvas rounded-lg border border-line p-3">
                <Mail className="h-4 w-4 text-accent shrink-0" />
                <span>Enter the 6-digit verification code sent to {email}.</span>
              </div>
              <input
                required
                maxLength={6}
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                className="w-full rounded-lg border border-line bg-canvas px-3 py-2.5 text-center text-lg font-mono tracking-[0.4em] focus:border-accent focus:outline-none"
                placeholder="000000"
              />
              <button
                type="submit"
                disabled={busy || otp.length !== 6}
                className="w-full rounded-lg bg-accent py-2.5 text-sm font-semibold text-canvas hover:bg-accent-hover transition disabled:opacity-50"
              >
                {busy ? "Verifying…" : "Verify & Continue"}
              </button>
              <button
                type="button"
                onClick={() => setStep(1)}
                className="w-full text-xs text-muted hover:text-ink"
              >
                Back
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
