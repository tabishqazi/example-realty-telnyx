// Codex verification harness. Deliberately retained synthetic records, no voice calls.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
await mkdir(new URL("../docs/evidence/", import.meta.url), { recursive: true });
const sec = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
await mkdir(new URL("../.monitor/", import.meta.url), { recursive: true });
const base = "https://tools-api-5531d4c9-d.telnyxcompute.com", crm = "https://demo-crm-api-d1c52bb8-a.telnyxcompute.com";
const aid = "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c";
const mode = process.argv[2];
if (!["prepare", "resume", "retention", "callback", "exhaustion"].includes(mode)) throw new Error("Select prepare, resume, retention, callback or exhaustion");
let checks = 0, rpcId = 0;
const startedAt = new Date().toISOString();
const checkpoint = new URL("../.monitor/phase7-lifecycle-checkpoint.json", import.meta.url);
const check = (ok, label) => { assert.ok(ok, label); checks++; console.log("PASS " + label); };
async function http(url, token = sec.admin_token, body) {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json", origin: base }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
const domain = async iid => (await http(base + "/admin/inquiries/" + iid + "/domain")).data;
async function fixture(iid, action) {
  const response = await http(base + "/admin/inquiries/" + iid + "/fixture", sec.admin_token, action ? { action } : undefined);
  if (action) check(response.status === 200 && response.data.accepted === true, "fixture " + action + " acknowledged");
  return response;
}
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return body + "." + createHmac("sha256", Buffer.from(sec.mcp_token_key, "base64url")).update(body).digest("base64url");
}
async function caller() {
  const iid = "i_phase7test_" + randomBytes(12).toString("hex"), cid = "phase7fixture-" + iid;
  await writeFile(new URL("../.monitor/phase7-lifecycle-" + mode + "-created.json", import.meta.url), JSON.stringify({ iid, createdAt: new Date().toISOString() }) + "\n");
  const response = await http(base + "/admin/inquiries/" + iid, sec.admin_token, { assistantId: aid, agentTarget: "+13642195149", callControlId: cid, channel: "phone_call", bookingEnabled: true });
  check(response.status === 200 && response.data.source === "tools-api:admin", "fresh fixture is explicitly admin initialized");
  const now = Math.floor(Date.now() / 1000), token = sign({ v: 1, iid, aid, agt: "+13642195149", cid, aud: "example-realty-mcp", be: true, iat: now, exp: now + 3600 });
  async function tool(name, args) {
    const response = await http(base + "/mcp", token, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
    check(response.status === 200 && !response.data.error, name + " transport");
    return JSON.parse(response.data.result.content[0].text);
  }
  return { iid, tool };
}
async function snapshot() {
  const response = await http(crm + "/snapshot", sec.crm_admin_token);
  check(response.status === 200, "canonical records remain readable");
  // No caller material is persisted or printed.
  return { visits: response.data.visits.map(v => ({ id: v.id, operationId: v.operationId, propertyId: v.propertyId, slotId: v.slotId })), callbacks: response.data.callbacks.map(c => ({ id: c.id, operationId: c.operationId })) };
}
async function waitFor(iid, predicate, limitMs = 240000) {
  const end = Date.now() + limitMs;
  while (Date.now() < end) {
    let state;
    try { state = await domain(iid); }
    catch { console.log("Protected fixture read unavailable; retrying within the original deadline."); await new Promise(resolve => setTimeout(resolve, 2000)); continue; }
    if (predicate(state)) return state;
    if (state.maintenance?.archiveOperatorReview) throw new Error("fixture_archive_operator_review");
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error("fixture_native_alarm_deadline");
}
async function evidence(kind, data) {
  await writeFile(new URL("../docs/evidence/phase-7-" + kind + "-" + Date.now() + ".json", import.meta.url), JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), checks, ...data, voiceOrVisualEvidence: false }, null, 2) + "\n");
}
if (mode === "prepare") {
  const before = await snapshot(), a = await caller();
  check((await fixture(a.iid, "hold")).status === 200, "isolated bounded maintenance hold accepted");
  const boot = await fixture(a.iid);
  check(boot.status === 200 && typeof boot.data.runtimeBootMarker === "string", "protected runtime boot marker is readable");
  const search = await a.tool("search_properties", { requirements: { budget: "80 lakh", minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: [] } });
  check(search.outcome === "matched", "authoritative catalog search matched");
  const p = search.properties[0]; let slots;
  for (let offset = 1; offset <= 5; offset++) {
    const date = new Date(Date.now() + 330 * 60000 + offset * 86400000).toISOString().slice(0, 10);
    slots = await a.tool("get_visit_slots", { propertyId: p.id, date, period: "any" });
    if (slots.outcome === "available" && slots.slots.length) break;
  }
  check(slots?.slots?.length > 0, "future synthetic visit slot exists");
  const prepared = await a.tool("prepare_visit", { propertyId: p.id, slotId: slots.slots[0].id, contact: { name: "Synthetic Restart Recovery", phone: "+12025550123" } });
  check(prepared.outcome === "prepared", "exact proposal prepared");
  const proposal = { proposalId: prepared.proposalId, proposalVersion: prepared.proposalVersion };
  check((await a.tool("confirm_visit_proposal", { ...proposal, acceptance: "accepted", utterance: "Yes, book the exact synthetic restart test visit" })).confirmation_status === "accepted", "explicit synthetic proposal acceptance recorded");
  const faultUrl = base + "/admin/inquiries/" + a.iid + "/fault";
  try {
    check((await http(faultUrl, sec.admin_token, { profile: "discard_booking_ack" })).data.armed === true, "isolated lost-booking-ack fault armed");
    let faultVisible = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const read = await http(faultUrl);
      if (read.status === 200 && read.data?.profile === "discard_booking_ack" && read.data.expiresAt > Date.now()) { faultVisible = true; break; }
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    check(faultVisible, "fault read-back confirms visibility before synthetic dispatch");
    let pending;
    for (let attempt = 0; attempt < 3; attempt++) {
      pending = await a.tool("create_site_visit", proposal);
      if (pending.status !== "error" || pending.code !== "dependency_failure") break;
      const currentState = await domain(a.iid);
      if (Object.keys(currentState.operations).length) break;
      console.log("Booking preflight dependency unavailable before dispatch; retrying the identical proposal.");
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    if (pending.status !== "pending") await evidence("lifecycle-prepare-failure", { inquiryId: a.iid, returnedStatus: pending.status ?? null, returnedOutcome: pending.outcome ?? null, returnedCode: pending.code ?? null, scope: "synthetic fixture", retained: true });
    check(pending.status === "pending", "inquiry is pending after canonical commit");
    const canonical = await http(crm + "/operations/" + pending.operationId, sec.crm_service_token);
    check(canonical.status === 200 && canonical.data.result.status === "confirmed", "one authoritative receipt is already committed");
    const state = await domain(a.iid);
    check(state.operations[pending.operationId].state === "pending", "fixture hold preserves unresolved inquiry before owner redeploy");
    await writeFile(checkpoint, JSON.stringify({ iid: a.iid, operationId: pending.operationId, receiptId: canonical.data.result.visit.id, bootMarker: boot.data.runtimeBootMarker, accessCount: state.accessCount, before, preparedAt: startedAt }, null, 2) + "\n");
    console.log("Prepared retained synthetic booking; deploy unchanged tools owner, then run resume.");
  } finally {
    let cleared = false;
    for (let attempt = 0; attempt < 3 && !cleared; attempt++) {
      try { const response = await http(faultUrl, sec.admin_token, { profile: "off" }); cleared = response.status === 200 && response.data.armed === false; } catch { console.log("Scoped fault cleanup acknowledgment unavailable; retrying the same off action."); }
    }
    check(cleared, "booking fault cleanup acknowledged");
  }
} else if (mode === "resume") {
  const saved = JSON.parse(await readFile(checkpoint, "utf8"));
  const status = await fixture(saved.iid);
  try {
    check(status.status === 200 && typeof status.data.runtimeBootMarker === "string" && status.data.runtimeBootMarker !== saved.bootMarker, "owner redeploy loaded a different runtime process marker");
    check((await domain(saved.iid)).operations[saved.operationId].state === "pending", "pending operation survived process replacement before recovery resumed");
  } finally {
    check((await fixture(saved.iid, "resume")).status === 200, "fixture hold removed and original native work rearmed");
  }
  const clock = Date.now();
  const recovered = await waitFor(saved.iid, s => s.operations[saved.operationId]?.state === "confirmed", 90000);
  check(recovered.accessCount === saved.accessCount, "native recovery used no further MCP call");
  check(recovered.operations[saved.operationId].result.visit.id === saved.receiptId && Object.keys(recovered.operations).length === 1, "original immutable operation recovered original receipt");
  const after = await snapshot();
  check(after.visits.length === saved.before.visits.length + 1 && after.visits.filter(v => v.operationId === saved.operationId).length === 1, "exactly one retained synthetic visit exists");
  check(saved.before.visits.every(v => after.visits.some(n => JSON.stringify(n) === JSON.stringify(v))), "all prior receipts and allocations survive owner redeploy");
  await evidence("hosted-restart", { inquiryId: saved.iid, operationId: saved.operationId, receiptId: saved.receiptId, runtimeMarkerChanged: true, nativeRecoveryMs: Date.now() - clock, noMcpAfterDispatch: true, limits: ["Owner redeploy and changed runtime marker, not a provider kill command", "Synthetic booking and deliberate lost acknowledgment; one receipt retained"] });
} else if (mode === "retention") {
  const a = await caller();
  check((await fixture(a.iid, "seed_retention")).status === 200, "fresh fixture seeded with explicitly backdated synthetic audit only");
  let state = await waitFor(a.iid, s => s.maintenance?.archiveCursor === 45 && !s.maintenance.archivePending);
  check(state.audit.length === 45 && state.maintenance.archiveLastManifestKey, "all 45 synthetic audit events archived before retention");
  const inspection = await promisify(execFile)("python", ["scripts/verify-archive.py", "--inspect", a.iid], { cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 60000, windowsHide: true, maxBuffer: 100000 });
  process.stdout.write(inspection.stdout);
  check(true, "actual private batch and manifest independently verified before retention");
  check((await fixture(a.iid, "wake_retention")).status === 200, "verified fixture retention scheduled through native alarm");
  state = await waitFor(a.iid, s => s.audit.length === 20, 30000);
  check(state.maintenance.retention.prunedCount === 25 && state.audit[0].seq === 26 && state.audit.at(-1).seq === 45, "native retention prunes 25 archived events and preserves 20 event tail");
  const beforeDup = state.maintenance.archiveRetry.totalAttempts;
  check((await fixture(a.iid, "duplicate")).status === 200, "two explicit early alarm handler invocations accepted on hosted fixture");
  const afterDup = await domain(a.iid);
  check(afterDup.maintenance.archiveRetry.totalAttempts === beforeDup && afterDup.maintenance.archiveCursor === 45, "duplicate handler injection preserves cursor and consumed attempts");
  check((await http(base + "/admin/inquiries/" + a.iid + "/access", sec.admin_token, { tool: "fixture:monotonic", at: Math.floor(Date.now() / 1000) })).status === 200, "ordinary post-prune mutation accepted");
  const final = await domain(a.iid);
  check(final.audit.at(-1).seq === 46, "post-prune audit sequence stays monotonic");
  await evidence("hosted-retention", { inquiryId: a.iid, archiveCursorBeforePrune: 45, pruned: 25, retained: 20, nextSequence: 46, duplicateHandlerInvocations: 2, limits: ["Synthetic audit was explicitly backdated eight days, not naturally aged caller data", "Duplicate handler injection, not observed provider redelivery", "No CRM booking or callback created"] });
} else if (mode === "exhaustion") {
  const before = await snapshot(), a = await caller();
  check((await fixture(a.iid, "seed_callback")).status === 200, "fixed callback claim persisted without sending a CRM callback");
  const first = await domain(a.iid), op = Object.values(first.callbacks)[0];
  const state = await waitFor(a.iid, s => s.callbacks[op.id]?.recovery?.terminal === true, 330000);
  const recovered = state.callbacks[op.id];
  check(!recovered.result && recovered.recovery.attempts === 5 && recovered.recovery.lastClassification === "operator_review" && recovered.recovery.lastFailure === "not_found", "five unresolved native GET attempts end in explicit operator review");
  check(state.accessCount === first.accessCount, "retry exhaustion used no caller MCP requests");
  const missing = await http(crm + "/operations/" + op.id, sec.crm_service_token);
  check(missing.status === 404, "alarm retries never created a canonical callback operation");
  const after = await snapshot();
  check(JSON.stringify(after) === JSON.stringify(before), "retry exhaustion preserves every canonical visit and callback without adding records");
  await evidence("hosted-exhaustion", { inquiryId: a.iid, operationId: op.id, attempts: recovered.recovery.attempts, terminal: true, outcome: "operator_review", lastFailure: "not_found", noMcpAfterClaim: true, canonicalBusinessWrites: false, limits: ["Deliberately uncommitted synthetic callback claim; not a naturally occurring CRM outage", "Archive exhaustions and forced worker process replacement are separate checks"] });
} else {
  const before = await snapshot(), a = await caller();
  check((await fixture(a.iid, "seed_callback")).status === 200, "fixed synthetic callback claim durably persisted before CRM dispatch");
  const first = await domain(a.iid), op = Object.values(first.callbacks)[0];
  check(op && !op.result, "callback inquiry begins unresolved");
  const commit = await http(crm + "/callbacks", sec.crm_service_token, { operationId: op.id, contact: { name: "Synthetic Phase Seven", phone: "+12025550123" }, reason: "Synthetic phase seven recovery verification", relatedVisitId: null });
  check(commit.status === 200 && commit.data.status === "ok", "authoritative CRM commits original synthetic callback");
  const canonicalId = commit.data.callback.id;
  const state = await waitFor(a.iid, s => !!s.callbacks[op.id]?.result, 90000);
  check(state.callbacks[op.id].result.callback.id === canonicalId && state.callbacks[op.id].recovery.lastClassification === "completed", "native lookup recovers exact original callback receipt");
  check(state.accessCount === first.accessCount, "callback recovery used no MCP request");
  const after = await snapshot();
  check(after.visits.length === before.visits.length && after.callbacks.length === before.callbacks.length + 1 && after.callbacks.filter(c => c.operationId === op.id).length === 1, "one callback retained and no visit added");
  check(before.callbacks.every(c => after.callbacks.some(n => JSON.stringify(n) === JSON.stringify(c))), "all previous callback receipts preserved");
  await evidence("hosted-callback", { inquiryId: a.iid, operationId: op.id, receiptId: canonicalId, noMcpAfterClaim: true, limits: ["Explicit synthetic admin claim then real CRM commit, not a voice call or callback delivery", "One synthetic CRM callback retained"] });
}
console.log(`PASS ${checks} ${mode} lifecycle checks`);
