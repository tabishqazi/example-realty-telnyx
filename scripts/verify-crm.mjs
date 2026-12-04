// Real Edge checks, isolated fixture agency. Never print credentials or contact data.
import { readFile, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const base = "https://demo-crm-api-d1c52bb8-a.telnyxcompute.com";
const secrets = JSON.parse(await readFile(new URL("../secrets.local.json", import.meta.url), "utf8"));
const checkpoint = new URL("../local-call-crm.json", import.meta.url);
let checks = 0;
function check(condition, label) { assert.ok(condition, label); checks++; console.log("PASS " + label); }
async function call(path, { method = "GET", body, token = secrets.crm_admin_token, agency } = {}) {
  const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(agency ? { "x-demo-agency": agency } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12000) });
  const data = await res.json(); return { status: res.status, data };
}
if (process.argv.includes("--persistence")) {
  const saved = JSON.parse(await readFile(checkpoint, "utf8"));
  const lookup = await call("/operations/" + saved.operationId, { agency: saved.agency });
  check(lookup.status === 200 && lookup.data.result.visit.id === saved.visitId, "receipt survived deployment");
  const snapshot = await call("/snapshot", { agency: saved.agency });
  check(snapshot.data.visits.length === saved.count && snapshot.data.slots.find(s => s.id === saved.slotId)?.available === false, "visits and occupied slot survived deployment");
} else {
  const agency = "check_" + randomBytes(6).toString("hex");
  check((await call("/properties", { method: "POST", body: { requirements: {} }, token: null })).status === 401, "unauthorized catalog rejected");
  check((await call("/seed", { method: "POST", body: {}, token: secrets.crm_service_token })).status === 403, "service cannot seed");
  check((await call("/snapshot", { token: secrets.crm_service_token, agency })).status === 403, "service cannot select isolated agency");
  check((await call("/seed", { method: "POST", body: { agency: "Isolated verification agency" }, agency })).status === 200, "isolated agency seeded");
  const snapshot = await call("/snapshot", { agency });
  check(snapshot.status === 200 && snapshot.data.properties.length === 8, "eight authoritative properties returned");
  const available = snapshot.data.slots.filter(s => s.available);
  check(available.length >= 3, "future shared-advisor availability present");
  function booking(id, slot, property = snapshot.data.properties[0]) {
    const value = { operationId: id, proposalId: "proposal_fixture", proposalVersion: 1, propertyId: property.id, propertyVersion: property.version, slotId: slot.id, slotVersion: slot.version, contact: { name: "Synthetic Caller", phone: "+12025550123" } };
    return { ...value, requestHash: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
  }
  const r1 = booking("op_" + randomBytes(6).toString("hex"), available[0]), r2 = booking("op_" + randomBytes(6).toString("hex"), available[0], snapshot.data.properties[1]);
  const race = await Promise.all([r1, r2].map(body => call("/bookings", { method: "POST", body, agency })));
  console.log("Race outcomes: " + JSON.stringify(race.map(r => ({ http: r.status, status: r.data.status, code: r.data.code, diagnostic: r.data.diagnostic }))));
  check(race.filter(r => r.data.status === "confirmed").length === 1 && race.filter(r => r.data.code === "slot_unavailable").length === 1, "two properties competing for one advisor slot have exactly one winner");
  const retryBody = booking("op_" + randomBytes(6).toString("hex"), available[1]);
  const duplicates = await Promise.all([1, 2].map(() => call("/bookings", { method: "POST", body: retryBody, agency })));
  check(duplicates.every(r => r.data.status === "confirmed") && duplicates[0].data.visit.id === duplicates[1].data.visit.id, "concurrent identical retries return one stable receipt");
  const changed = { ...retryBody, propertyId: snapshot.data.properties[1].id }; delete changed.requestHash;
  changed.requestHash = createHash("sha256").update(JSON.stringify(changed)).digest("hex");
  check((await call("/bookings", { method: "POST", body: changed, agency })).status === 409, "changed content under same operation ID rejected");
  // Deliberately discard an acknowledged response. This is NOT an actual network timeout.
  const discarded = booking("op_" + randomBytes(6).toString("hex"), available[2]);
  await call("/bookings", { method: "POST", body: discarded, agency });
  const recovered = await call("/operations/" + discarded.operationId, { agency });
  const retried = await call("/bookings", { method: "POST", body: discarded, agency });
  check(recovered.data.result.status === "confirmed" && recovered.data.result.visit.id === retried.data.visit.id, "discarded response recovered from original operation receipt");
  const after = await call("/snapshot", { agency });
  check(after.data.visits.length === 3, "three logical winners produce exactly three visits");
  check(after.data.audit.filter(e => e.action === "create_visit").length === 4, "each unique attempted booking has one mutation audit");
  check((await call("/reset", { method: "POST", body: {}, agency })).status === 409, "reset cannot erase receipts or in-flight capacity");
  await writeFile(checkpoint, JSON.stringify({ agency, operationId: retryBody.operationId, visitId: duplicates[0].data.visit.id, slotId: retryBody.slotId, count: 3 }, null, 2));
  console.log("Isolated fixture: " + agency);
}
console.log(`PASS ${checks} hosted CRM checks`);
