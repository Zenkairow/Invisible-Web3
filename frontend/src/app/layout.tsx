import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { Toaster } from "sonner";
import "./globals.css";
import { AuthProvider } from "@/context/AuthContext";

export const metadata: Metadata = {
  title: "Invisible Web3 — Programmable Payments OS",
  description:
    "UPI-simple global payments, instant automated settlements, milestone escrows, and programmable AI spending — powered silently by ERC-4337 Account Abstraction.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="font-sans antialiased bg-canvas text-ink min-h-screen selection:bg-accent/30 selection:text-ink">
        <AuthProvider>
          {children}
          <Toaster
            theme="dark"
            position="bottom-right"
            toastOptions={{
              style: {
                background: "#161B24",
                border: "1px solid #222A36",
                color: "#F4F6F9",
              },
            }}
          />
        </AuthProvider>
      </body>
    </html>
  );
}
