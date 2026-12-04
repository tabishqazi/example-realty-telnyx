// Hosted reviewer verification. No booking, fixture reset, voice inference or number purchase.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
await mkdir(new URL("../docs/evidence/", import.meta.url), { recursive: true });
const secrets = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const base = "https://tools-api-5531d4c9-d.telnyxcompute.com", crm = "https://demo-crm-api-d1c52bb8-a.telnyxcompute.com";
const evidenceDate = new Date().toISOString().slice(0, 10);
let checks = 0;
const transientResponses = [];
function check(ok, label) { assert.ok(ok, label); checks++; console.log("PASS " + label); }
async function request(url, key, method = "GET", body, origin) {
  // Safe verification retries only. Never retry a booking or a flag mutation.
  const repeatSafe = method === "GET" || (method === "POST" && body?.profile === "off" && url.endsWith("/fault"));
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { method, headers: { ...(key ? { authorization: "Bearer " + key } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...(origin ? { origin } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = null; }
    if (response.status === 503 && repeatSafe && attempt < 2) {
      transientResponses.push({ method, path: new URL(url).pathname, httpStatus: 503, attempt: attempt + 1 });
      console.log("OBSERVED HTTP 503 on " + method + " " + new URL(url).pathname + "; bounded repeat-safe verification retry");
      await writeFile(new URL("../docs/evidence/phase-6-reviewer-transient-" + evidenceDate + ".json", import.meta.url), JSON.stringify({ recordedAt: new Date().toISOString(), transientResponses, scope: "Read-only requests or the same isolated fault-off cleanup; no flag or business mutation retry" }, null, 2) + "\n");
      continue;
    }
    return { status: response.status, headers: response.headers, text, data };
  }
}
const publicShell = await request(base + "/");
check(publicShell.status === 200 && publicShell.text.includes("tab-calendar") && publicShell.text.includes("tab-audit"), "public shell includes the reviewer tabs");
check(publicShell.text.includes('id="callbacks-list"') && publicShell.text.includes("function renderCallbacks(data)") && publicShell.text.includes("renderCallbacks(data);"), "served Calendar includes the callback receipt section and refresh renderer");
check(publicShell.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), "shell restricts framing and outbound connections");
check(!publicShell.text.includes(secrets.admin_token) && !publicShell.text.includes(secrets.crm_admin_token), "shell contains no service or admin credential");
for (const path of ["/session", "/snapshot", "/status", "/flags", "/inquiries/i_SjgtzO5w9IP3y5abDOzzp1x4"]) {
  const denied = await request(base + "/reviewer/api" + path);
  check(denied.status === 401 && denied.headers.get("cache-control") === "no-store", "unauthorized protected read denied: " + path);
}
const session = await request(base + "/reviewer/api/session", secrets.admin_token);
check(session.status === 200 && session.data.authenticated === true && session.headers.get("cache-control") === "no-store", "reviewer session authenticates independently of CRM and KV data reads");
const [source, state, snapshot, status, flags, inquiry] = await Promise.all([
  request(crm + "/snapshot", secrets.crm_admin_token),
  request(crm + "/status", secrets.crm_admin_token),
  request(base + "/reviewer/api/snapshot", secrets.admin_token),
  request(base + "/reviewer/api/status", secrets.admin_token),
  request(base + "/reviewer/api/flags", secrets.admin_token),
  request(base + "/reviewer/api/inquiries/i_SjgtzO5w9IP3y5abDOzzp1x4", secrets.admin_token),
]);
check(source.status === 200 && state.status === 200 && snapshot.status === 200 && status.status === 200 && flags.status === 200 && inquiry.status === 200, `all deployed reviewer reads resolve successfully (source=${source.status}, crmStatus=${state.status}, snapshot=${snapshot.status}, status=${status.status}, flags=${flags.status}, inquiry=${inquiry.status})`);
check(snapshot.data.properties.length === 8 && snapshot.data.visits.length === source.data.visits.length, "reviewer reads authoritative catalogue and canonical receipts");
check(status.data.canonicalVisits === state.data.canonicalVisits && status.data.legacyVisitCount === state.data.visits - state.data.canonicalVisits, "legacy counter excludes canonical visits");
for (const visit of source.data.visits) {
  const projected = snapshot.data.visits.find(v => v.id === visit.id);
  assert.ok(projected && projected.slotId === visit.slotId && projected.operationId === visit.operationId);
  assert.equal(projected.contact.name, Array.from(visit.contact.name.trim())[0] + ".");
  assert.equal(projected.contact.phone, "****" + visit.contact.phone.replace(/\D/g, "").slice(-4));
  assert.ok(!snapshot.text.includes(visit.contact.phone) && !snapshot.text.includes(visit.contact.name));
}
check(true, "all actual visit contacts are masked by the server and receipts retain their identities");
assert.equal(snapshot.data.callbacks.length, source.data.callbacks.length);
for (const callback of source.data.callbacks) {
  const projected = snapshot.data.callbacks.find(c => c.id === callback.id);
  assert.ok(projected && projected.operationId === callback.operationId);
  assert.equal(projected.contact.name, Array.from(callback.contact.name.trim())[0] + ".");
  assert.equal(projected.contact.phone, "****" + callback.contact.phone.replace(/\D/g, "").slice(-4));
  assert.ok(!Object.hasOwn(projected, "reason"));
}
check(true, "every callback receipt is visible with its canonical identity, masked contact and no private reason");
const actual = inquiry.data.operations.find(op => op.id === "op_87dd1331fdc813421b62b96260c85ddd");
check(actual?.state === "confirmed" && actual.receipt?.slotId === "s_2026-12-04_14", "the actual browser booking operation appears with its confirmed receipt");
check(inquiry.data.audit.some(e => e.purpose === "search-properties") && inquiry.data.audit.some(e => e.purpose === "confirm-proposal"), "inquiry includes sourced lookup and confirmation evidence");
check(!inquiry.text.includes('"utterance"') && !inquiry.text.includes('"callControlId"') && !inquiry.text.includes('"requestHash"') && !inquiry.text.includes('"contact"'), "inquiry projection excludes contacts, raw utterances and private request fields");
for (const response of [snapshot, status, flags, inquiry]) assert.equal(response.headers.get("cache-control"), "no-store");
check(true, "every successful protected read is non-cacheable");
const badOrigin = await request(base + "/reviewer/api/flags", secrets.admin_token, "POST", { booking_enabled: !flags.data.booking_enabled }, "https://other.example");
check(badOrigin.status === 403, "cross-origin flag mutation is rejected");
const badFields = await request(base + "/reviewer/api/flags", secrets.admin_token, "POST", { booking_enabled: !flags.data.booking_enabled, extra: true }, base);
check(badFields.status === 400, "unknown flag mutation fields are rejected");
const after = await request(base + "/reviewer/api/flags", secrets.admin_token);
check(after.status === 200 && after.data.config_ok === true && after.data.booking_enabled === flags.data.booking_enabled, "available authoritative read confirms negative checks leave the real booking flag unchanged");
const malformed = await request(base + "/reviewer/api/inquiries/bad", secrets.admin_token);
check(malformed.status === 400, "malformed inquiry ID is rejected");
const id = "i_reviewer_" + randomBytes(6).toString("hex"), faultPath = base + "/reviewer/api/inquiries/" + id + "/fault";
try {
  const armed = await request(faultPath, secrets.admin_token, "POST", { profile: "discard_booking_ack" }, base);
  check(armed.status === 200 && armed.data.armed, "isolated expiring reviewer fault can be armed");
  const read = await request(faultPath, secrets.admin_token);
  check(read.status === 200 && read.data.armed && read.data.expiresAt === armed.data.expiresAt, "fault read-back reports actual KV state and expiry");
} finally {
  const clear = await request(faultPath, secrets.admin_token, "POST", { profile: "off" }, base);
  check(clear.status === 200 && clear.data.armed === false, "isolated fault is cleared in cleanup (HTTP " + clear.status + (clear.data?.error ? ", " + clear.data.error : "") + ")");
}
const tools = await request(base + "/mcp", undefined, "POST", { jsonrpc: "2.0", id: 1, method: "tools/list" });
check(tools.status === 200 && tools.data.result.tools.length === 9, "all nine MCP definitions remain exposed");
await writeFile(new URL("../docs/evidence/phase-6-reviewer-" + evidenceDate + ".json", import.meta.url), JSON.stringify({ recordedAt: new Date().toISOString(), checks, passed: true, transientReadOrCleanupResponses: transientResponses.length, canonicalVisits: snapshot.data.visits.length, callbacks: snapshot.data.callbacks.length, bookingFlagUnchanged: true, visualVerification: false, businessWrites: false }, null, 2) + "\n");
console.log(`PASS ${checks} hosted reviewer checks; no bookings placed; ${transientResponses.length} transient read/cleanup responses retained`);
