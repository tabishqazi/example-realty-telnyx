import { describe, it, expect } from "vitest";
import {
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { verifyTelnyxSignature } from "../shared/webhook";

function makeKeypair() {
  return generateKeyPairSync("ed25519");
}

function pubB64(pub: KeyObject): string {
  const der = pub.export({ type: "spki", format: "der" }) as Buffer;
  const raw = der.subarray(der.length - 32);
  return raw.toString("base64");
}

function signBody(priv: KeyObject, ts: number, body: string): string {
  const data = Buffer.from(`${ts}|${body}`, "utf8");
  return sign(null, data, priv).toString("base64");
}

describe("Telnyx Ed25519 webhook verification", () => {
  it("accepts a correctly signed body", async () => {
    const kp = makeKeypair();
    const body = JSON.stringify({ data: { id: "evt_1", event_type: "assistant.initialization", payload: { call_control_id: "v3:abc" } } });
    const ts = Math.floor(Date.now() / 1000);
    const headers = { "telnyx-timestamp": String(ts), "telnyx-signature-ed25519": signBody(kp.privateKey, ts, body) };
    const res = await verifyTelnyxSignature(body, headers, pubB64(kp.publicKey), ts);
    expect(res.ok).toBe(true);
  });

  it(" rejects a tampered body", async () => {
    const kp = makeKeypair();
    const body = JSON.stringify({ data: { id: "evt_1" } });
    const ts = Math.floor(Date.now() / 1000);
    const headers = { "telnyx-timestamp": String(ts), "telnyx-signature-ed25519": signBody(kp.privateKey, ts, body) };
    const res = await verifyTelnyxSignature(body + "tampered", headers, pubB64(kp.publicKey), ts);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("signature-mismatch");
  });

  it("rejects a missing signature", async () => {
    const kp = makeKeypair();
    const body = "{}";
    const ts = Math.floor(Date.now() / 1000);
    const res = await verifyTelnyxSignature(body, { "telnyx-timestamp": String(ts) }, pubB64(kp.publicKey), ts);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("missing-signature");
  });

  it("rejects a stale timestamp (replay window)", async () => {
    const kp = makeKeypair();
    const body = "{}";
    const ts = Math.floor(Date.now() / 1000) - 600;
    const headers = { "telnyx-timestamp": String(ts), "telnyx-signature-ed25519": signBody(kp.privateKey, ts, body) };
    const res = await verifyTelnyxSignature(body, headers, pubB64(kp.publicKey), Math.floor(Date.now() / 1000));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("timestamp-window");
  });

  it("is case-insensitive on header names", async () => {
    const kp = makeKeypair();
    const body = "{}";
    const ts = Math.floor(Date.now() / 1000);
    const headers = { "Telnyx-Timestamp": String(ts), "TELNYX-SIGNATURE-ED25519": signBody(kp.privateKey, ts, body) };
    const res = await verifyTelnyxSignature(body, headers, pubB64(kp.publicKey), ts);
    expect(res.ok).toBe(true);
  });

  void randomBytes;
});
