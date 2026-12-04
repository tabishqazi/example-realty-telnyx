// Read-only hosted monitor verification. Never prints tokens or CRM contact data.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
const root = new URL("../", import.meta.url);
const config = JSON.parse(await readFile(new URL("config/monitor.json", root), "utf8"));
const secrets = JSON.parse(await readFile(new URL("secrets.local.json", root), "utf8"));
assert.match(config.hostedMonitor, /^https:\/\/[a-z0-9-]+\.telnyxcompute\.com$/);
assert.ok(secrets.monitor_token && secrets.admin_token);
let checks = 0;
function check(value, label) { assert.ok(value, label); checks++; console.log("PASS " + label); }
async function get(path, token) {
  return fetch(config.hostedMonitor + path, { headers: token ? { authorization: "Bearer " + token } : {}, redirect: "error", signal: AbortSignal.timeout(15000) });
}
async function aggregateCheckpoint() {
  // Public aggregate counters only. Never request /snapshot, contacts or receipt rows.
  const response = await fetch(config.crm + "/status", { signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, "CRM aggregate status available"); const data = await response.json();
  assert.ok(Number.isInteger(data.canonicalVisits) && Number.isInteger(data.callbacks));
  return { visits: data.canonicalVisits, callbacks: data.callbacks, epoch: data.epoch };
}
const before = await aggregateCheckpoint();
const shell = await get("/"); const html = await shell.text();
check(shell.status === 200 && html.includes("Service monitor"), "public monitor shell served");
check(shell.headers.get("cache-control") === "no-store" && shell.headers.get("content-security-policy")?.includes("script-src 'nonce-"), "shell has no-store and nonce CSP");
check(Object.entries(secrets).filter(([key, value]) => /token|enc_key/.test(key) && typeof value === "string" && value.length >= 16).every(([, value]) => !html.includes(value)), "shell contains no private credential values");
for (const token of [undefined, "invalid-monitor-token", secrets.admin_token]) {
  const response = await get("/api/status", token);
  check(response.status === 401 && response.headers.get("cache-control") === "no-store" && !response.headers.has("access-control-allow-origin"), "unauthorized access denied without CORS");
}
for (const query of ["?target=https://example.invalid", "?inquiry=invalid", "?inquiry=i_a&inquiry=i_b"]) {
  check((await get("/api/status" + query, secrets.monitor_token)).status === 400, "unapproved target or invalid scope rejected");
}
const samples = [];
for (let n = 0; n < 2; n++) {
  const response = await get("/api/status", secrets.monitor_token); const data = await response.json();
  check(response.status === 200 && data.execution === "browser_supervised" && data.targets?.length === 5, "authenticated monitor completes five-probe round");
  check(data.targets.every(row => typeof row.ok === "boolean" && Number.isFinite(row.latencyMs)) && data.staleAfterMs === 35000 && data.deadlineMs === 4000, "probe results carry bounded latency and freshness policy");
  const text = JSON.stringify(data);
  check(Object.entries(secrets).filter(([key, value]) => /token|enc_key/.test(key) && typeof value === "string" && value.length >= 16).every(([, value]) => !text.includes(value)) && !/"contact"|"utterance"/.test(text), "probe response excludes credentials and caller fields");
  samples.push({ checkedAt: data.checkedAt, state: data.state, targets: data.targets });
}
const after = await aggregateCheckpoint(); check(JSON.stringify(before) === JSON.stringify(after), "aggregate visit/callback counters and fixture epoch unchanged");
const result = { checkedAt: new Date().toISOString(), checks, passed: true, url: config.hostedMonitor, samples, canonicalVisits: after.visits, canonicalCallbacks: after.callbacks, aggregateCountersUnchanged: true, receiptIdentityCheck: false, browserSupervised: true, independentProvider: false, unattendedScheduler: false, voiceTested: false, visualVerified: false };
await mkdir(new URL(".monitor/", root), { recursive: true });
await writeFile(new URL(".monitor/hosted-monitor-check.json", root), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify({ checks, passed: true, states: samples.map(row => row.state), visualVerified: false, pushedToGithub: false }));
