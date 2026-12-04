import { describe, it, expect } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import { signCredential, verifyCredential, maskTarget } from "../shared/token";
import type { McpCredentialPayload } from "../shared/types";

function key(): string {
  return randomBytes(32).toString("base64url");
}

describe("MCP credential token", () => {
  it("requires the configured audience, assistant and a call claim at the live boundary", () => {
    const k = key(), expectedScope = { audience: "example-realty-mcp", assistantId: "assistant-unit" };
    const payload: McpCredentialPayload = { v: 1, iid: "i_unit", agt: null, be: true, iat: 100, exp: 200, aud: expectedScope.audience, aid: expectedScope.assistantId, cid: "call-unit" };
    expect(verifyCredential(signCredential(payload, k), k, 150, expectedScope).ok).toBe(true);
    for (const patch of [{ aud: "other" }, { aid: "other" }, { cid: "" }, { be: "true" }, { exp: 100 }, { exp: 5000 }]) {
      const invalid = { ...payload, ...patch } as McpCredentialPayload;
      expect(verifyCredential(signCredential(invalid, k), k, 150, expectedScope).ok).toBe(false);
    }
    expect(verifyCredential(signCredential(payload, k), k, 200, expectedScope).ok).toBe(false);
  });
  it("rejects a correctly signed null JSON payload without throwing", () => {
    const k = key(), body = Buffer.from("null").toString("base64url"), sig = createHmac("sha256", Buffer.from(k, "base64url")).update(body).digest("base64url");
    expect(() => verifyCredential(body + "." + sig, k, 150)).not.toThrow();
    expect(verifyCredential(body + "." + sig, k, 150).ok).toBe(false);
  });
  it("verifies a credential it signed", () => {
    const k = key();
    const payload: McpCredentialPayload = {
      v: 1,
      iid: "i_abc",
      agt: "+15551234567",
      be: true,
      iat: 1_000_000,
      exp: 1_000_300,
    };
    const token = signCredential(payload, k);
    const res = verifyCredential(token, k, 1_000_100);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.payload.iid).toBe("i_abc");
  });

  it("rejects an expired credential", () => {
    const k = key();
    const token = signCredential(
      { v: 1, iid: "i_exp", agt: null, be: false, iat: 100, exp: 200 },
      k,
    );
    const res = verifyCredential(token, k, 201);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("expired");
  });

  it("rejects a wrong-key signature", () => {
    const k1 = key();
    const k2 = key();
    const token = signCredential({ v: 1, iid: "i_k", agt: null, be: true, iat: 100, exp: 200 }, k1);
    const res = verifyCredential(token, k2, 150);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("signature");
  });

  it("rejects a tampered signature", () => {
    const k = key();
    const token = signCredential({ v: 1, iid: "i_t", agt: null, be: true, iat: 100, exp: 200 }, k);
    const [body] = token.split(".");
    const fakeSig = randomBytes(32).toString("base64url");
    const res = verifyCredential(`${body}.${fakeSig}`, k, 150);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("signature");
  });

  it("rejects a missing credential", () => {
    const k = key();
    const res = verifyCredential("", k, 150);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("missing");
  });

  it("rejects a model-supplied bare inquiry id (no signature)", () => {
    const k = key();
    // The assistant must not be able to grant access by naming an inquiry id.
    const res = verifyCredential("i_abc", k, 150);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("malformed");
  });

  it("maskTarget hides the middle of a phone number", () => {
    expect(maskTarget("+15551234567")).toBe("+1***67");
    expect(maskTarget(null as unknown as string)).toBe(null as unknown as string);
  });

  it("signing the raw payload with a different length key is rejected", () => {
    expect(() => createHmac("sha256", Buffer.alloc(16)).digest()).toBeDefined();
    expect(() => signCredential({ v: 1, iid: "x", agt: null, be: true, iat: 1, exp: 2 }, "AAAA")).toThrow();
  });
});
