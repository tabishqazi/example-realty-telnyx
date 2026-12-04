/**
 * AES-256-GCM per-caller credential encryption (encryption-secret transport).
 *
 * Matches the Telnyx encrypted_dynamic_variables scheme:
 *   base64url( nonce(12) || ciphertext+tag )
 * The same base64url 32-byte key is stored as an integration secret on Telnyx
 * (so Telnyx can decrypt) and as an Edge secret on the context function
 * (so the context function can encrypt). The plaintext is the signed MCP
 * credential string from token.ts.
 *
 * Pure module: depends only on node:crypto, so it is unit-testable off-platform.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export function encryptCredential(plaintext: string, keyB64u: string): string {
  const key = Buffer.from(keyB64u, "base64url");
  if (key.length !== 32) throw new Error(`MCP_ENC_KEY must be 32 bytes, got ${key.length}`);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, enc, tag]).toString("base64url");
}

export function decryptCredential(ciphertextB64u: string, keyB64u: string): string {
  const key = Buffer.from(keyB64u, "base64url");
  if (key.length !== 32) throw new Error(`MCP_ENC_KEY must be 32 bytes, got ${key.length}`);
  const buf = Buffer.from(ciphertextB64u, "base64url");
  if (buf.length < 29) throw new Error("ciphertext too short");
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const enc = buf.subarray(12, buf.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
  return dec.toString("utf8");
}
