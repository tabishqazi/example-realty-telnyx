// Read-only hosted Phase 8 verification. Checkpoints contain no contacts or raw snapshots.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const root = new URL("../", import.meta.url);
const config = JSON.parse(await readFile(new URL("config/monitor.json", root), "utf8"));
const secrets = JSON.parse(await readFile(new URL("secrets.local.json", root), "utf8"));
if (!secrets.admin_token || !secrets.crm_admin_token) throw new Error("Local verification credentials missing");
let checks = 0;
const check = (condition, label) => { assert.ok(condition, label); checks++; console.log("PASS " + label); };
async function request(url, token, body) {
  const response = await fetch(url, { method: body ? "POST" : "GET", headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  const data = await response.json().catch(() => null);
  return { status: response.status, data, headers: response.headers };
}
async function receipts() {
  const response = await request(config.crm + "/snapshot", secrets.crm_admin_token);
  check(response.status === 200 && Array.isArray(response.data.visits), "authoritative receipts remain readable");
  const publicVisits = response.data.visits.map(v => ({ id: v.id, operationId: v.operationId, propertyId: v.propertyId, slotId: v.slotId, createdAt: v.createdAt })).sort((a, b) => a.id.localeCompare(b.id));
  // Contact material is never serialized to the checkpoint, output or evidence.
  return { count: publicVisits.length, receiptDigest: createHash("sha256").update(JSON.stringify(publicVisits)).digest("hex") };
}
await mkdir(new URL(".monitor/", root), { recursive: true });
const checkpoint = new URL(".monitor/receipt-checkpoint.json", root);
if (process.argv.includes("--before")) {
  await writeFile(checkpoint, JSON.stringify(await receipts()) + "\n"); console.log("Saved contact-free persistence checkpoint; no writes to hosted data");
} else {
  const previous = JSON.parse(await readFile(checkpoint, "utf8"));
  check(JSON.stringify(await receipts()) === JSON.stringify(previous), "receipt identities, allocation references and total survived deployment unchanged");
  for (const [name, token] of [["context", secrets.admin_token], ["tools", secrets.admin_token], ["crm", secrets.crm_service_token]]) {
    const denied = await request(config[name] + "/health/ready");
    check(denied.status === 401, name + " readiness denies unauthenticated access");
    check((await request(config[name] + "/health/live")).status === 200, name + " liveness remains accessible");
    const response = await request(config[name] + "/health/ready", token);
    check(response.status === 200 && response.data.ready === true && response.headers.get("cache-control") === "no-store", name + " bounded dependency readiness succeeds without cacheable state");
    check(/^[a-f0-9-]{36}$/.test(response.headers.get("x-request-id") ?? ""), name + " response is correlated to structured request logs");
  }
  const state = await request(config.tools + "/admin/observability?inquiry=i_SjgtzO5w9IP3y5abDOzzp1x4", secrets.admin_token);
  check(state.status === 200 && state.data.application.counts.confirmed === 1, "selected real browser inquiry exposes its confirmed outcome");
  check(state.data.application.scope === "selected_inquiry" && state.data.application.automaticRecovery === true && state.data.application.recoveryMode === "booking_receipt_lookup_only" && state.data.application.callbackAutomaticRecovery === true, "selected-inquiry scope and lookup-only booking recovery limits remain explicit");
  check(!/contact|phone|utterance|callControlId|requestHash/.test(JSON.stringify(state.data)), "operational view excludes caller and credential material");
  check((await request(config.tools + "/admin/observability?inquiry=other", secrets.admin_token)).status === 400, "invalid selected inquiry is rejected");
  const denied = await request(config.tools + "/mcp", undefined, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_service_status", arguments: {} } });
  check(denied.status === 200 && denied.data.error?.code === -32001 && !denied.data.result, "unauthenticated MCP call still fails closed");
  console.log(`PASS ${checks} hosted observability checks; no bookings, calls or flag changes`);
}
