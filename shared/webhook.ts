/**
 * Telnyx webhook (Ed25519) signature verification.
 *
 * Exactly mirrors the official telnyx-node verifier (src/lib/webhooks.ts):
 *   signed payload = `${telnyx-timestamp}|${rawBody}`
 *   public key    = base64 -> 32 raw Ed25519 bytes
 *   signature     = base64 -> 64 bytes
 *   tolerance     = 300 seconds
 *
 * Uses globalThis.crypto.subtle (WebCrypto), available in the Edge runtime and
 * in Node >= 18, so the same code runs in tests and in production.
 *
 * Pure module: no platform dependencies, unit-testable off-platform.
 */
import type { headerGetter } from "./types";

const TOLERANCE_SECONDS = 300;

function b64decode(value: string): Uint8Array {
  // Telnyx public key and signatures are standard base64 (with padding).
  // WebCrypto wants the raw bytes underneath.
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function atob(input: string): string {
  return Buffer.from(input, "base64").toString("binary");
}

export type VerifyWebhookResult = { ok: true } | { ok: false; reason: string };

export async function verifyTelnyxSignature(
  rawBody: string,
  headers: Record<string, string>,
  publicKeyB64: string,
  nowSec: number,
): Promise<VerifyWebhookResult> {
  if (!publicKeyB64) return { ok: false, reason: "no-public-key" };

  const get = makeHeaderGetter(headers);
  const signature = get("telnyx-signature-ed25519");
  const timestamp = get("telnyx-timestamp");
  if (!signature) return { ok: false, reason: "missing-signature" };
  if (!timestamp) return { ok: false, reason: "missing-timestamp" };
  if (!/^\d+$/.test(timestamp)) return { ok: false, reason: "timestamp-format" };
  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts)) return { ok: false, reason: "timestamp-format" };
  if (Math.abs(nowSec - ts) > TOLERANCE_SECONDS) return { ok: false, reason: "timestamp-window" };

  let sigBytes: Uint8Array;
  try {
    sigBytes = b64decode(signature);
  } catch {
    return { ok: false, reason: "signature-encoding" };
  }
  if (sigBytes.length !== 64) return { ok: false, reason: "signature-length" };

  let keyBytes: Uint8Array;
  try {
    keyBytes = b64decode(publicKeyB64);
  } catch {
    return { ok: false, reason: "key-encoding" };
  }
  if (keyBytes.length !== 32) return { ok: false, reason: "key-length" };

  const data = new TextEncoder().encode(`${timestamp}|${rawBody}`);

  let valid = false;
  try {
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey("raw", keyBytes as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    valid = await subtle.verify("Ed25519", key, sigBytes as BufferSource, data as BufferSource);
  } catch {
    return { ok: false, reason: "crypto-error" };
  }
  return valid ? { ok: true } : { ok: false, reason: "signature-mismatch" };
}

function makeHeaderGetter(headers: Record<string, string>): (name: string) => string | undefined {
  const lowered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v;
  return (name: string) => lowered[name.toLowerCase()];
}

export { type headerGetter };
