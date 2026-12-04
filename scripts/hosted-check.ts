/**
 * Hosted Phase 0-R1 checks against the deployed Edge Functions.
 *
 * Uses the real shared/token signer (inlined) so the credential minted here
 * is byte-identical to what the deployed verifier expects.
 *
 * CORRECTED from the original: assertions check exact HTTP statuses,
 * JSON-RPC result/error fields, actor state changes, and negative cases.
 * Any failed assertion exits nonzero. Each run uses an isolated inquiry id.
 *
 * Run: node --experimental-strip-types scripts/hosted-check.ts
 */
import { readFile } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";

// AssertState and helpers inlined (not imported from shared/) so this script
// runs under node --experimental-strip-types without extension resolution.
interface AssertState {
  passed: number;
  failed: number;
  failures: string[];
}
function newAssertState(): AssertState {
  return { passed: 0, failed: 0, failures: [] };
}
function assertTrue(st: AssertState, label: string, cond: boolean, msg: string): void {
  if (cond) st.passed++; else { st.failed++; st.failures.push(`[${label}] ${msg}`); }
}
function assertEqual<T>(st: AssertState, label: string, actual: T, expected: T, desc: string): void {
  if (actual === expected) st.passed++; else { st.failed++; st.failures.push(`[${label}] ${desc}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
interface ProbeResult { status: number; text: string; json: unknown | null; ok: boolean }
async function parseResponse(res: Response): Promise<ProbeResult> {
  const text = await res.text();
  let json: unknown | null = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, ok: res.ok };
}
function assertStatus(st: AssertState, label: string, p: ProbeResult, expected: number): void {
  assertEqual(st, label, p.status, expected, "HTTP status");
}
function assertJsonRpcResult(st: AssertState, label: string, p: ProbeResult): void {
  if (!p.json || typeof p.json !== "object") { assertTrue(st, label, false, "response is not JSON"); return; }
  const o = p.json as Record<string, unknown>;
  assertTrue(st, label, o.jsonrpc === "2.0", "jsonrpc field missing or wrong");
  assertTrue(st, label, o.error === undefined, `unexpected JSON-RPC error: ${JSON.stringify(o.error)}`);
  assertTrue(st, label, o.result !== undefined, "result field missing");
}
function assertJsonRpcError(st: AssertState, label: string, p: ProbeResult, expectedCode?: number): void {
  if (!p.json || typeof p.json !== "object") { assertTrue(st, label, false, "response is not JSON"); return; }
  const o = p.json as Record<string, unknown>;
  assertTrue(st, label, o.jsonrpc === "2.0", "jsonrpc field missing or wrong");
  assertTrue(st, label, o.error !== undefined, "expected JSON-RPC error but got result");
  if (expectedCode !== undefined && o.error) {
    const e = o.error as Record<string, unknown>;
    assertEqual(st, label, e.code, expectedCode, "JSON-RPC error code");
  }
}
function toolResultJson(p: ProbeResult): Record<string, unknown> | null {
  if (!p.json || typeof p.json !== "object") return null;
  const o = p.json as Record<string, unknown>;
  const result = o.result;
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  const content = r.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0] as Record<string, unknown>;
  if (typeof first.text !== "string") return null;
  try { return JSON.parse(first.text) as Record<string, unknown>; } catch { return null; }
}

interface SecretStore {
  mcp_token_key: string;
  admin_token: string;
  crm_admin_token: string;
  crm_service_token: string;
  mcp_enc_key: string;
  telnyx_public_key: string;
}

type McpCredentialPayload = { v: 1; iid: string; agt: string | null; be: boolean; iat: number; exp: number; aud: string; aid: string; cid: string };

// Mirrors shared/token.ts signCredential so the token minted here is accepted
// by the deployed (shared-based) verifier. Any drift fails this check loudly.
function signCredential(payload: McpCredentialPayload, keyB64u: string): string {
  const key = Buffer.from(keyB64u, "base64url");
  if (key.length !== 32) throw new Error("bad key");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", key).update(body, "utf8").digest().toString("base64url");
  return `${body}.${sig}`;
}

const TOOLS = "https://tools-api-5531d4c9-d.telnyxcompute.com";
const CRM = "https://demo-crm-api-d1c52bb8-a.telnyxcompute.com";
const TIMEOUT_MS = 15000;

/** Bounded fetch with a timeout via AbortController. */
async function probe(
  label: string,
  url: string,
  init: RequestInit,
  st: AssertState,
): Promise<ReturnType<typeof parseResponse>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const p = await parseResponse(res);
    console.log(`[${label}] ${init.method ?? "GET"} ${url.replace(/^https:\/\/[^/]+/, "")} -> ${p.status} ${p.text.length}b :: ${p.text.slice(0, 160)}`);
    return p;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    assertTrue(st, label, false, `fetch failed: ${msg}`);
    return Promise.reject(e);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const sec = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8")) as SecretStore;
  const st = newAssertState();

  // Isolated inquiry id per run so state never bleeds between runs.
  const RUN_ID = randomBytes(6).toString("hex");
  const INQUIRY = "i_hosted_" + RUN_ID;
  console.log(`Run inquiry: ${INQUIRY}`);

  const adminAuth = (extra?: Record<string, string>) => ({
    Authorization: `Bearer ${sec.admin_token}`,
    "content-type": "application/json",
    ...extra,
  });

  const mcp = (id: number | null, method: string, params?: unknown, auth?: string) => ({
    method: "POST" as const,
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  // --- 1. CRM mutation protection ---
  console.log("\n--- 1. CRM: unauthorized /seed (expect 401) ---");
  const p1 = await probe("crm-seed-noauth", `${CRM}/seed`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"agency":"evil"}' }, st);
  assertStatus(st, "crm-seed-noauth", p1, 401);

  console.log("--- 1b. CRM: unauthorized /visits (expect 401) ---");
  const p1b = await probe("crm-visits-noauth", `${CRM}/visits`, { method: "POST" }, st);
  assertStatus(st, "crm-visits-noauth", p1b, 401);

  const crmAuth = { "content-type": "application/json", Authorization: `Bearer ${sec.crm_admin_token}` };
  console.log("--- 1c. CRM: authorized /seed (expect 200) ---");
  const p1c = await probe("crm-seed-auth", `${CRM}/seed`, { method: "POST", headers: crmAuth, body: '{"agency":"Example Realty"}' }, st);
  assertStatus(st, "crm-seed-auth", p1c, 200);

  // --- 2. Admin initialize inquiry (provenance: tools-api:admin) ---
  console.log("\n--- 2. admin initialize inquiry ---");
  const p2 = await probe("init", `${TOOLS}/admin/inquiries/${INQUIRY}`, {
    method: "POST",
    headers: adminAuth(),
    body: JSON.stringify({ assistantId: "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c", agentTarget: "+15550001111", callControlId: "hosted-cc-" + RUN_ID, channel: "phone_call", bookingEnabled: true }),
  }, st);
  assertStatus(st, "init", p2, 200);
  if (p2.json) {
    const o = p2.json as Record<string, unknown>;
    assertEqual(st, "init", o.source, "tools-api:admin", "audit source is tools-api:admin not context-api");
    assertEqual(st, "init", o.alreadyInitialized, false, "first init not already initialized");
    assertEqual(st, "init", o.accessCount, 0, "accessCount is 0");
  }

  // --- 3. MCP initialize (no auth required) ---
  console.log("--- 3. MCP initialize ---");
  const p3 = await probe("mcp-init", `${TOOLS}/mcp`, mcp(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }), st);
  assertStatus(st, "mcp-init", p3, 200);
  assertJsonRpcResult(st, "mcp-init", p3);

  // --- 4. MCP tools/list ---
  console.log("--- 4. MCP tools/list ---");
  const p4 = await probe("mcp-list", `${TOOLS}/mcp`, mcp(2, "tools/list"), st);
  assertStatus(st, "mcp-list", p4, 200);
  assertJsonRpcResult(st, "mcp-list", p4);
  if (p4.json) {
    const r = (p4.json as Record<string, unknown>).result as Record<string, unknown>;
    const tools = r?.tools as unknown[];
    assertEqual(st, "mcp-list", tools?.length, 9, "verification plus eight domain tools");
  }

  // --- 5. MCP tools/call ABSENT credential (expect JSON-RPC error) ---
  console.log("--- 5. MCP tools/call absent credential ---");
  const p5 = await probe("mcp-noauth", `${TOOLS}/mcp`, mcp(3, "tools/call", { name: "get_service_status", arguments: {} }), st);
  assertStatus(st, "mcp-noauth", p5, 200);
  assertJsonRpcError(st, "mcp-noauth", p5, -32001);

  // --- 5b. MCP tools/call WRONG credential ---
  console.log("--- 5b. MCP tools/call wrong credential ---");
  const p5b = await probe("mcp-wrong", `${TOOLS}/mcp`, mcp(4, "tools/call", { name: "get_service_status", arguments: {} }, "not-a-real-token"), st);
  assertStatus(st, "mcp-wrong", p5b, 200);
  assertJsonRpcError(st, "mcp-wrong", p5b, -32001);

  // --- 5c. MCP tools/call forged bare inquiry id ---
  console.log("--- 5c. MCP tools/call forged bare inquiry id ---");
  const p5c = await probe("mcp-forged", `${TOOLS}/mcp`, mcp(5, "tools/call", { name: "get_service_status", arguments: {} }, INQUIRY), st);
  assertStatus(st, "mcp-forged", p5c, 200);
  assertJsonRpcError(st, "mcp-forged", p5c, -32001);

  // --- 6. MCP tools/call VALID credential (first, accesses=1) ---
  const now = Math.floor(Date.now() / 1000);
  const token = signCredential({ v: 1, iid: INQUIRY, agt: "+15550001111", be: true, iat: now, exp: now + 3600, aud: "example-realty-mcp", aid: "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c", cid: "hosted-cc-" + RUN_ID }, sec.mcp_token_key);
  console.log("--- 6. MCP tools/call valid credential (first) ---");
  const p6 = await probe("mcp-ok1", `${TOOLS}/mcp`, mcp(6, "tools/call", { name: "get_service_status", arguments: {} }, token), st);
  assertStatus(st, "mcp-ok1", p6, 200);
  assertJsonRpcResult(st, "mcp-ok1", p6);
  const toolJson1 = toolResultJson(p6);
  if (toolJson1) {
    assertEqual(st, "mcp-ok1", toolJson1.status, "ok", "tool status ok");
    assertEqual(st, "mcp-ok1", toolJson1.accesses, 1, "accesses is 1");
    assertEqual(st, "mcp-ok1", toolJson1.ready, true, "ready is true");
    assertEqual(st, "mcp-ok1", toolJson1.booking_enabled, true, "booking_enabled is true");
  } else {
    assertTrue(st, "mcp-ok1", false, "tool result is not JSON");
  }

  // --- 7. MCP tools/call VALID credential again (accesses=2) ---
  console.log("--- 7. MCP tools/call valid credential (second) ---");
  const p7 = await probe("mcp-ok2", `${TOOLS}/mcp`, mcp(7, "tools/call", { name: "get_service_status", arguments: {} }, token), st);
  assertStatus(st, "mcp-ok2", p7, 200);
  assertJsonRpcResult(st, "mcp-ok2", p7);
  const toolJson2 = toolResultJson(p7);
  assertEqual(st, "mcp-ok2", toolJson2?.accesses, 2, "accesses is 2");

  // --- 8. admin status (shared actor: accessCount=2) ---
  console.log("--- 8. admin read status ---");
  const p8 = await probe("status", `${TOOLS}/admin/inquiries/${INQUIRY}`, { method: "GET", headers: { Authorization: `Bearer ${sec.admin_token}` } }, st);
  assertStatus(st, "status", p8, 200);
  if (p8.json) {
    const o = p8.json as Record<string, unknown>;
    assertEqual(st, "status", o.initialized, true, "initialized true");
    assertEqual(st, "status", o.accessCount, 2, "accessCount is 2");
    const binding = o.binding as Record<string, unknown> | null;
    assertTrue(st, "status", binding !== null, "binding present");
    if (binding) {
      assertEqual(st, "status", binding.callControlId, "hosted-cc-" + RUN_ID, "binding callControlId matches");
    }
  }

  // --- 9. admin audit (provenance check: source is tools-api:admin, not context-api) ---
  console.log("--- 9. admin read audit ---");
  const p9 = await probe("audit", `${TOOLS}/admin/inquiries/${INQUIRY}/audit`, { method: "GET", headers: { Authorization: `Bearer ${sec.admin_token}` } }, st);
  assertStatus(st, "audit", p9, 200);
  if (p9.json) {
    const o = p9.json as Record<string, unknown>;
    const audit = o.audit as Array<Record<string, unknown>>;
    assertTrue(st, "audit", Array.isArray(audit) && audit.length >= 1, "audit has events");
    if (audit && audit.length >= 1) {
      assertEqual(st, "audit", audit[0]?.source, "tools-api:admin", "first audit source is tools-api:admin (not context-api)");
      assertEqual(st, "audit", audit[0]?.purpose, "initialize", "first audit purpose is initialize");
    }
  }

  // --- 10. duplicate initialization is idempotent ---
  console.log("--- 10. duplicate admin initialize (idempotent) ---");
  const p10 = await probe("dup-init", `${TOOLS}/admin/inquiries/${INQUIRY}`, {
    method: "POST",
    headers: adminAuth(),
    body: JSON.stringify({ assistantId: "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c", agentTarget: "+15550001111", callControlId: "hosted-cc-" + RUN_ID, channel: "phone_call", bookingEnabled: true }),
  }, st);
  assertStatus(st, "dup-init", p10, 200);
  if (p10.json) {
    const o = p10.json as Record<string, unknown>;
    assertEqual(st, "dup-init", o.alreadyInitialized, true, "duplicate init alreadyInitialized true");
    assertEqual(st, "dup-init", o.accessCount, 2, "duplicate init preserves accessCount=2");
  }

  // --- 11. unauthorized admin access ---
  console.log("--- 11. unauthorized admin access (expect 401) ---");
  const p11 = await probe("admin-noauth", `${TOOLS}/admin/inquiries/${INQUIRY}`, { method: "GET" }, st);
  assertStatus(st, "admin-noauth", p11, 401);

  // --- 12. CRM status (read, open) ---
  console.log("--- 12. CRM status (read) ---");
  const p12 = await probe("crm-status", `${CRM}/status`, { method: "GET" }, st);
  assertStatus(st, "crm-status", p12, 200);

  // --- Summary ---
  const total = st.passed + st.failed;
  const exitCode = st.failed === 0 ? 0 : 1;
  const message = st.failed === 0 ? `PASS: ${st.passed}/${total} assertions passed` : `FAIL: ${st.failed}/${total} assertions failed`;
  console.log(`\n${message}`);
  if (exitCode !== 0) {
    console.error("Failures:");
    for (const f of st.failures) console.error("  " + f);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error("hosted-check error:", e);
  process.exit(1);
});
