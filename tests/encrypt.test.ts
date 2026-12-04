import { describe, it, expect } from "vitest";
import { encryptCredential, decryptCredential } from "../shared/encrypt";
import { randomBytes } from "node:crypto";

function key(): string {
  return randomBytes(32).toString("base64url");
}

describe("AES-256-GCM credential encryption", () => {
  it("round-trips the signed credential", () => {
    const k = key();
    const plaintext = "body.sig";
    const ct = encryptCredential(plaintext, k);
    expect(ct).not.toContain(plaintext);
    expect(decryptCredential(ct, k)).toBe(plaintext);
  });

  it("rejects decryption with the wrong key (auth tag mismatch)", () => {
    const k1 = key();
    const k2 = key();
    const ct = encryptCredential("secret", k1);
    expect(() => decryptCredential(ct, k2)).toThrow();
  });

  it("rejects tampered ciphertext", () => {
    const k = key();
    const ct = encryptCredential("secret", k);
    const buf = Buffer.from(ct, "base64url");
    buf[12 + 5] ^= 0xff;
    expect(() => decryptCredential(buf.toString("base64url"), k)).toThrow();
  });

  it("each encryption uses a fresh nonce", () => {
    const k = key();
    const a = encryptCredential("x", k);
    const b = encryptCredential("x", k);
    expect(a).not.toBe(b);
  });
});
