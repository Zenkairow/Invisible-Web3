import { z } from "zod";
import dotenv from "dotenv";
import crypto from "crypto";

dotenv.config();

// Publicly leaked Hardhat default addresses/keys — strictly banned in non-test environments.
const BANNED_DEFAULT_KEYS = new Set([
  "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
]);

function normalizeHexKey(val?: string): string | undefined {
  if (!val || val.trim() === "") return undefined;
  return val.trim().replace(/^0x/i, "").toLowerCase();
}

const envSchema = z
  .object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  APP_URL: z.string().url().default("http://localhost:3000"),
  API_PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1).default("postgresql://postgres:postgres@localhost:5432/invisible_web3"),

  JWT_ACCESS_SECRET: z.string().min(16).default(() =>
    process.env.NODE_ENV === "production" ? "" : crypto.randomBytes(32).toString("hex")
  ),
  OTP_PEPPER: z.string().min(16).default(() =>
    process.env.NODE_ENV === "production" ? "" : crypto.randomBytes(32).toString("hex")
  ),
  SESSION_KEY_ENCRYPTION_KEY: z.string().min(32).default(() =>
    process.env.NODE_ENV === "production" ? "" : crypto.randomBytes(32).toString("hex")
  ),
  WEBHOOK_HMAC_SECRET: z.string().min(16).default(() =>
    process.env.NODE_ENV === "production" ? "" : crypto.randomBytes(32).toString("hex")
  ),

  RUN_EMBEDDED_WORKER: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
  SANDBOX_DEMO_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false"),

  FIAT_RAIL_MODE: z.enum(["sandbox", "razorpayx"]).default("sandbox"),
  RAZORPAYX_WEBHOOK_SECRET: z.string().optional(),

  DEFAULT_INR_PER_USDC: z.coerce.number().positive().default(84.5),
  DEFAULT_INR_PER_ETH: z.coerce.number().positive().default(250_000),
  PROTOCOL_FEE_BPS: z.coerce.number().int().min(0).max(500).default(100),

  COOKIE_SAME_SITE: z
    .enum(["lax", "none"])
    .default(() => (process.env.NODE_ENV === "production" ? "none" : "lax")),

  EMAIL_MODE: z.enum(["resend", "smtp", "log"]).default("log"),
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default("Invisible Web3 <noreply@invisibleweb3.app>"),

  CHAIN_ID: z.coerce.number().int().default(11155111),
  SEPOLIA_RPC_URL: z.string().url().default("https://ethereum-sepolia-rpc.publicnode.com"),
  SEPOLIA_RPC_FALLBACK_URLS: z.string().default("https://sepolia.drpc.org"),
  USDC_MODE: z.enum(["test", "circle"]).default("test"),
  BUNDLER_RPC_URL: z.string().optional().default(""),

  VERIFYING_SIGNER_PRIVATE_KEY: z.string().optional(),
  SETTLEMENT_OPERATOR_PRIVATE_KEY: z.string().optional(),
  CREDENTIAL_ISSUER_PRIVATE_KEY: z.string().optional(),
  RELAYER_PRIVATE_KEY: z.string().optional(),

  ENTRY_POINT_ADDRESS: z.string().default("0x0000000071727De22E5E9d8BAf0edAc6f37da032"),
  ACCOUNT_FACTORY_ADDRESS: z.string().optional().default(""),
  SPONSOR_PAYMASTER_ADDRESS: z.string().optional().default(""),
  SETTLEMENT_VAULT_ADDRESS: z.string().optional().default(""),
  INVOICE_ESCROW_ADDRESS: z.string().optional().default(""),
  CREDENTIAL_REGISTRY_ADDRESS: z.string().optional().default(""),
  USDC_ADDRESS: z.string().optional().default(""),
})
  .superRefine((val, ctx) => {
    // Zod v4 .default() short-circuits field validators, so explicitly enforce fail-closed secret lengths.
    const secretChecks: Array<[string, string, number]> = [
      ["JWT_ACCESS_SECRET", val.JWT_ACCESS_SECRET, 16],
      ["OTP_PEPPER", val.OTP_PEPPER, 16],
      ["SESSION_KEY_ENCRYPTION_KEY", val.SESSION_KEY_ENCRYPTION_KEY, 32],
      ["WEBHOOK_HMAC_SECRET", val.WEBHOOK_HMAC_SECRET, 16],
    ];
    for (const [key, secret, minLen] of secretChecks) {
      if (!secret || secret.length < minLen) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} must be at least ${minLen} characters when NODE_ENV=${val.NODE_ENV}`,
        });
      }
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv) return cachedEnv;
  const parsed = envSchema.parse(process.env);

  const keyEntries = [
    ["VERIFYING_SIGNER_PRIVATE_KEY", parsed.VERIFYING_SIGNER_PRIVATE_KEY],
    ["SETTLEMENT_OPERATOR_PRIVATE_KEY", parsed.SETTLEMENT_OPERATOR_PRIVATE_KEY],
    ["CREDENTIAL_ISSUER_PRIVATE_KEY", parsed.CREDENTIAL_ISSUER_PRIVATE_KEY],
    ["RELAYER_PRIVATE_KEY", parsed.RELAYER_PRIVATE_KEY],
  ] as const;

  for (const [name, value] of keyEntries) {
    const clean = normalizeHexKey(value);
    if (clean && BANNED_DEFAULT_KEYS.has(clean)) {
      throw new Error(
        `SECURITY ERROR: ${name} is set to a publicly known Hardhat default key. Rotate it immediately.`
      );
    }
  }

  cachedEnv = parsed;
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}

export function getCorsOrigins(): string[] {
  return getEnv()
    .CORS_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function getRpcUrls(): string[] {
  const env = getEnv();
  const fallbacks = env.SEPOLIA_RPC_FALLBACK_URLS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [env.SEPOLIA_RPC_URL, ...fallbacks];
}

export function getRefreshCookieOptions() {
  const env = getEnv();
  const sameSite = env.COOKIE_SAME_SITE;
  return {
    httpOnly: true,
    sameSite,
    secure: env.NODE_ENV === "production" || sameSite === "none",
    path: "/api/auth",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

export function hasOnChainConfig(): boolean {
  const env = getEnv();
  return Boolean(
    env.ACCOUNT_FACTORY_ADDRESS &&
      env.SPONSOR_PAYMASTER_ADDRESS &&
      env.SETTLEMENT_VAULT_ADDRESS &&
      env.INVOICE_ESCROW_ADDRESS &&
      env.CREDENTIAL_REGISTRY_ADDRESS &&
      env.USDC_ADDRESS
  );
}
