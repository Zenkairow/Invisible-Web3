import crypto from "crypto";

/**
 * Prints fresh cryptographically random 32-byte hex secrets to stdout ONLY.
 * Never writes to disk or modifies .env files.
 */
const keys = [
  "JWT_ACCESS_SECRET",
  "OTP_PEPPER",
  "SESSION_KEY_ENCRYPTION_KEY",
  "WEBHOOK_HMAC_SECRET",
] as const;

for (const name of keys) {
  console.log(`${name}=${crypto.randomBytes(32).toString("hex")}`);
}
