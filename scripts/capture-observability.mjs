// Programmatic Phase 8 evidence using the Edge CLI's own auth and local dashboard.
// No OpenCode auth-store reads, caller data, keys, raw runtime bodies or visual claims.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const exec = promisify(execFile), root = fileURLToPath(new URL("../", import.meta.url));
const cli = process.env.TELNYX_EDGE_CLI ?? join(root, ".tools/edge-v0.7.3/telnyx-edge-v0.7.3-windows-amd64/telnyx-edge.exe");
async function command(args) { const { stdout } = await exec(cli, args, { timeout: 30_000, maxBuffer: 4_000_000, windowsHide: true }); return JSON.parse(stdout); }
const functions = [];
for (const name of ["tools-api", "context-api", "demo-crm-api"]) {
  const deployment = await command(["deployments", name, "--json"]);
  const active = deployment.data?.find(row => row.active && row.deploy_status === "deploy_ok");
  if (!active) throw new Error("Active deployment missing");
  const metrics = await command(["metrics", name, "--since", "1h", "--json"]);
  const fields = ["start_time", "end_time", "request_count", "request_success_count", "request_client_error_count", "request_error_count", "request_latency_p50_ms", "request_latency_p95_ms", "request_latency_p99_ms"];
  functions.push({ name, revision: active.revision_id, shippedAt: active.shipped_at, runtimeImage: active.image, metrics: (metrics.data ?? []).map(row => Object.fromEntries(fields.filter(key => key in row).map(key => [key, row[key]]))) });
}
const logs = await command(["logs", "tools-api", "--type", "runtime", "--since", "10m", "--last", "100", "--json"]);
const logRows = Array.isArray(logs.data) ? logs.data : Array.isArray(logs.logs) ? logs.logs : [];
const structured = [];
for (const row of logRows) {
  try {
    const message = typeof row.message === "string" ? JSON.parse(row.message) : null;
    if (message?.release !== "phase8-observability-v1" || message.event !== "http_request") continue;
    if (!/^[a-f0-9-]{36}$/.test(message.request_id)) continue;
    structured.push({ at: message.at, service: message.service, release: message.release, event: message.event, requestId: message.request_id, httpStatus: message.http_status, durationMs: message.duration_ms });
  } catch { /* Provider logs outside this allowlist are never copied. */ }
}
const response = await fetch("http://127.0.0.1:8791/", { signal: AbortSignal.timeout(4000) });
const html = await response.text();
const statusResponse = await fetch("http://127.0.0.1:8791/status", { signal: AbortSignal.timeout(4000) });
const status = await statusResponse.json();
if (response.status !== 200 || statusResponse.status !== 200 || !Array.isArray(status.targets)) throw new Error("Dashboard HTTP verification failed");
const evidence = { recordedAt: new Date().toISOString(), functions, structuredRequestSample: structured.slice(-5), structuredRequestSamplesAvailable: structured.length, dashboard: { httpStatus: response.status, noStore: response.headers.get("cache-control") === "no-store", csp: response.headers.get("content-security-policy"), staleClockPresent: html.includes("Date.now()-last.checkedAt>last.staleAfterMs"), safeTextRendering: html.includes("td.textContent=String(value)"), visualVerified: false }, monitor: { state: status.state, checkedAt: status.checkedAt, stale: status.stale, intervalMs: status.intervalMs, deadlineMs: status.deadlineMs, targets: status.targets.map(target => ({ id: target.id, ok: target.ok, reason: target.reason, latencyMs: target.latencyMs, failures: target.failures })) }, caveats: ["Metrics aggregate mixed HTTP traffic and can lag; HTTP success is not a booking outcome.", "The dashboard was checked programmatically, not visually.", "This is supervised laptop dependency monitoring, not unattended production coverage."] };
await mkdir(join(root, "docs/evidence"), { recursive: true });
await writeFile(join(root, "docs/evidence/phase-8-observability-2026-12-02.json"), JSON.stringify(evidence, null, 2) + "\n");
console.log(JSON.stringify({ evidence: "docs/evidence/phase-8-observability-2026-12-02.json", functions: functions.map(row => ({ name: row.name, revision: row.revision })), structuredRequestSamples: structured.length, dashboardHttp: response.status, monitorState: status.state, visualVerified: false }));
