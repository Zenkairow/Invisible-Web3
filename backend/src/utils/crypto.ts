import crypto from "crypto";

/**
 * Derive a deterministic 32-byte encryption key from arbitrary secret input.
 */
function deriveKey(secret: string): Buffer {
  return crypto.createHash("sha256").update(secret).digest();
}

/**
 * Encrypt sensitive key material (e.g., demo/session private keys) with AES-256-GCM.
 * Returns base64url envelope: iv.tag.ciphertext
 */
export function encryptSecret(plaintext: string, secret: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptSecret(envelope: string, secret: string): string {
  const parts = envelope.split(".");
  if (parts.length !== 3) throw new Error("Invalid encrypted secret envelope");
  const [ivB64, tagB64, ctB64] = parts;
  const key = deriveKey(secret);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(ctB64, "base64url")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function hashOtp(code: string, pepper: string): string {
  return crypto.createHmac("sha256", pepper).update(code).digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Compute HMAC-SHA256 webhook signature over `timestamp.rawBody`.
 */
export function signWebhookPayload(rawBody: Buffer | string, timestamp: string, secret: string): string {
  const bodyBuf = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(bodyBuf)
    .digest("hex");
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  maxSkewSeconds = 300
): { valid: boolean; reason?: string } {
  if (!timestamp || !signature) return { valid: false, reason: "Missing signature headers" };
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) return { valid: false, reason: "Invalid signature timestamp" };
  const skew = Math.abs(Math.floor(Date.now() / 1000) - tsNum);
  if (skew > maxSkewSeconds) return { valid: false, reason: "Webhook timestamp outside replay window" };

  const expected = signWebhookPayload(rawBody, timestamp, secret);
  if (!safeEqualHex(expected, signature)) {
    return { valid: false, reason: "HMAC signature mismatch" };
  }
  return { valid: true };
}
