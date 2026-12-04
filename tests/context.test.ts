import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import handler from "../context-api/src/index";
import { ASSISTANT_ID, MCP_AUDIENCE } from "../shared/platform";
import { decryptCredential } from "../shared/encrypt";
import { verifyCredential } from "../shared/token";
const pair = generateKeyPairSync("ed25519"), publicKey = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const signingKey = randomBytes(32).toString("base64url"), encryptionKey = randomBytes(32).toString("base64url");
const original = { ...process.env };
beforeEach(() => { process.env.TELNYX_PUBLIC_KEY = publicKey; process.env.MCP_TOKEN_KEY = signingKey; process.env.MCP_ENC_KEY = encryptionKey; process.env.ADMIN_TOKEN = "unit-admin"; });
afterEach(() => { for (const key of ["TELNYX_PUBLIC_KEY", "MCP_TOKEN_KEY", "MCP_ENC_KEY", "ADMIN_TOKEN"]) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; } });
function request(patch: Record<string, unknown> = {}, signed = true) {
  const body = JSON.stringify({ data: { id: "evt_unit", event_type: "assistant.initialization", payload: { assistant_id: ASSISTANT_ID, telnyx_conversation_channel: "phone_call", call_control_id: "unit-call", telnyx_agent_target: "+13642195149", ...patch } } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("https://context.test/init", { method: "POST", body, headers: signed ? { "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(timestamp + "|" + body), pair.privateKey).toString("base64") } : {} });
}
function env(config: unknown = { booking_enabled: true }) {
  let initializations = 0;
  const bindings = { CONFIG: { get: async () => config }, INQUIRY: { idFromName: (id: string) => ({ initialize: async () => { initializations++; return { inquiryId: id, alreadyInitialized: false, accessCount: 0 }; }, getStatus: async () => ({ initialized: false }), probe: async () => ({ available: true }) }) } };
  return { bindings: bindings as unknown as Parameters<typeof handler.fetch>[1], count: () => initializations };
}
describe("signed initialization and bounded dependency probe", () => {
  it("delivers a scoped encrypted credential after trusted state initialization", async () => {
    const e = env(), res = await handler.fetch(request(), e.bindings), body = await res.json();
    expect(res.status).toBe(200); expect(e.count()).toBe(1);
    expect(body.dynamic_variables).toEqual({ booking_enabled: "true", service_ready: "true" });
    const token = decryptCredential(body.encrypted_dynamic_variables.mcp_token, encryptionKey);
    const verified = verifyCredential(token, signingKey, Math.floor(Date.now() / 1000), { audience: MCP_AUDIENCE, assistantId: ASSISTANT_ID });
    expect(verified.ok).toBe(true); if (verified.ok) expect(verified.payload.cid).toBe("unit-call");
  });
  it("rejects unsigned requests before touching state", async () => { const e = env(); expect((await handler.fetch(request({}, false), e.bindings)).status).toBe(401); expect(e.count()).toBe(0); });
  it("does not create state for another assistant or a missing call ID", async () => {
    for (const patch of [{ assistant_id: "other" }, { call_control_id: null }]) {
      const e = env(), body = await (await handler.fetch(request(patch), e.bindings)).json();
      expect(e.count()).toBe(0); expect(body.dynamic_variables.booking_enabled).toBe("false"); expect(body.encrypted_dynamic_variables).toEqual({});
    }
  });
  it("fails closed on malformed configuration and unavailable keys", async () => {
    const e = env({ booking_enabled: "true" });
    expect((await (await handler.fetch(request(), e.bindings)).json()).dynamic_variables.service_ready).toBe("false"); expect(e.count()).toBe(0);
    delete process.env.MCP_ENC_KEY;
    const missing = await (await handler.fetch(request(), env().bindings)).json(); expect(missing.dynamic_variables.booking_enabled).toBe("false"); expect(missing.encrypted_dynamic_variables).toEqual({});
  });
  it("stops waiting for KV after its bounded deadline without issuing a credential", async () => {
    const e = env(); e.bindings.CONFIG.get = () => new Promise(() => {});
    const res = await handler.fetch(request(), e.bindings), body = await res.json();
    expect(body.dynamic_variables.service_ready).toBe("false"); expect(e.count()).toBe(0);
  });
  it("protects the non-voice dependency probe and checks actual bindings", async () => {
    const e = env();
    expect((await handler.fetch(new Request("https://context.test/admin/probe"), e.bindings)).status).toBe(401);
    const response = await handler.fetch(new Request("https://context.test/admin/probe", { headers: { authorization: "Bearer unit-admin" } }), e.bindings);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ready: true, kv: "ok", shared_actor: "ok" });
    expect(e.count()).toBe(0);
  });
});
