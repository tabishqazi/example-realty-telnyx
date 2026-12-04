/**
 * Per-call MCP credential: a self-contained HMAC-signed token.
 *
 * The context function issues one credential per call and delivers it
 * encrypted to Telnyx (encrypted_dynamic_variables). Telnyx decrypts it and
 * forwards it as `Authorization: Bearer <token>` to the MCP server, which
 * verifies the HMAC with the shared signing key.
 *
 * A model-supplied inquiry id cannot forge this credential, because the
 * signature is computed with a secret the model never sees. This enforces
 * architecture invariant 9 ("A model-supplied inquiry ID cannot grant access").
 *
 * Pure module: depends only on node:crypto, so it is unit-testable off-platform.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { McpCredentialPayload } from "./types";

function b64uEncode(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

function b64uDecode(str: string): Buffer {
  return Buffer.from(str, "base64url");
}

function decodeKey(keyB64u: string): Buffer {
  const k = Buffer.from(keyB64u, "base64url");
  if (k.length !== 32) throw new Error(`MCP_TOKEN_KEY must be 32 bytes, got ${k.length}`);
  return k;
}

/** Sign a credential payload and return `payloadB64u.signatureB64u`. */
export function signCredential(payload: McpCredentialPayload, keyB64u: string): string {
  const key = decodeKey(keyB64u);
  const body = b64uEncode(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = createHmac("sha256", key).update(body, "utf8").digest();
  return `${body}.${b64uEncode(sig)}`;
}

export type VerifyResult =
  | { ok: true; payload: McpCredentialPayload }
  | { ok: false; reason: string };

/** Verify a credential. Checks structure, signature, and expiry. */
export function verifyCredential(token: string, keyB64u: string, nowSec: number, expectedScope?: { audience: string; assistantId: string }): VerifyResult {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) {
    return { ok: false, reason: "missing" };
  }
  const dot = token.lastIndexOf(".");
  if (dot <= 0 || dot >= token.length - 1) return { ok: false, reason: "malformed" };
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let keyBuf: Buffer;
  try {
    keyBuf = decodeKey(keyB64u);
  } catch {
    return { ok: false, reason: "key" };
  }
  const expected = createHmac("sha256", keyBuf).update(body, "utf8").digest();
  let given: Buffer;
  try {
    given = b64uDecode(sig);
  } catch {
    return { ok: false, reason: "sig-encoding" };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "signature" };
  }
  let payload: McpCredentialPayload;
  try {
    payload = JSON.parse(b64uDecode(body).toString("utf8")) as McpCredentialPayload;
  } catch {
    return { ok: false, reason: "payload" };
  }
  if (!payload || typeof payload !== "object" || payload.v !== 1 || typeof payload.iid !== "string" || !/^[A-Za-z0-9_-]{1,120}$/.test(payload.iid) || typeof payload.be !== "boolean" || (payload.agt !== null && typeof payload.agt !== "string")) {
    return { ok: false, reason: "payload-shape" };
  }
  if (!Number.isSafeInteger(payload.exp) || nowSec >= payload.exp) {
    return { ok: false, reason: "expired" };
  }
  if (!Number.isSafeInteger(payload.iat) || payload.iat < 0 || payload.iat > nowSec + 60 || payload.exp <= payload.iat || payload.exp - payload.iat > 3600) {
    return { ok: false, reason: "iat" };
  }
  if (expectedScope && (payload.aud !== expectedScope.audience || payload.aid !== expectedScope.assistantId || typeof payload.cid !== "string" || !payload.cid.trim())) return { ok: false, reason: "scope" };
  return { ok: true, payload };
}

/** Mask an agent/end-user target for logs: keep country code, mask the rest. */
export function maskTarget(target: string | null): string {
  if (!target) return null as unknown as string;
  const digits = target.replace(/\D/g, "");
  if (digits.length < 5) return "***";
  return `+${digits.slice(0, 1)}***${digits.slice(-2)}`;
}
