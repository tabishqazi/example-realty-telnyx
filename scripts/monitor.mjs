// Independent laptop supervisor. No inference, booking writes, or outbound alerts.
import { createServer } from "node:http";
import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { advance, classify, validateResult, view, probeDetails, INTERVAL_MS, DEADLINE_MS } from "../shared/monitor-core.ts";
const root = new URL("../", import.meta.url);
export async function loadMonitor() {
  const config = JSON.parse(await readFile(new URL("config/monitor.json", root), "utf8"));
  const secrets = JSON.parse(await readFile(new URL("secrets.local.json", root), "utf8"));
  if (!secrets.admin_token || !secrets.crm_service_token) throw new Error("Monitor credentials missing from local secret configuration");
  for (const name of ["context", "tools", "crm"]) if (!/^https:\/\/[a-z0-9-]+\.telnyxcompute\.com$/.test(config[name])) throw new Error("Invalid monitor target");
  const inquiry = process.env.MONITOR_INQUIRY;
  if (inquiry && !/^i_[A-Za-z0-9_-]{1,100}$/.test(inquiry)) throw new Error("Invalid MONITOR_INQUIRY");
  const targets = [
    { id: "context_dependencies", url: config.context + "/admin/probe", kind: "ready", token: secrets.admin_token },
    { id: "tools_dependencies", url: config.tools + "/admin/observability" + (inquiry ? "?inquiry=" + inquiry : ""), kind: "ready", token: secrets.admin_token },
    { id: "crm_actor", url: config.crm + "/health/ready", kind: "ready", token: secrets.crm_service_token },
    { id: "mcp_schema", url: config.tools + "/mcp", kind: "tools", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    { id: "mcp_auth_boundary", url: config.tools + "/mcp", kind: "auth_denial", body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_service_status", arguments: {} } } },
  ];
  return { config, targets };
}
export async function probe(target, fetcher = fetch) {
  const start = performance.now();
  let reason, details = [], requestId;
  try {
    const response = await fetcher(target.url, { method: target.body ? "POST" : "GET", headers: { ...(target.token ? { authorization: "Bearer " + target.token } : {}), ...(target.body ? { "content-type": "application/json" } : {}) }, body: target.body ? JSON.stringify(target.body) : undefined, signal: AbortSignal.timeout(DEADLINE_MS) });
    const data = await response.json().catch(() => null);
    const correlation = response.headers?.get("x-request-id");
    if (/^[a-f0-9-]{36}$/.test(correlation ?? "")) requestId = correlation;
    details = probeDetails(data);
    reason = validateResult(target.kind, response.status, data);
  } catch (error) { reason = classify(error); }
  return { id: target.id, ok: reason === null, reason: reason ?? "ok", checkedAt: Date.now(), latencyMs: Math.round(performance.now() - start), ...(details.length ? { details } : {}), ...(requestId ? { requestId } : {}) };
}
export function dashboard() {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Example Realty monitor</title>
<style>body{font:17px system-ui;max-width:900px;margin:40px auto;padding:0 20px;background:#f6f7fa;color:#172033}#state{font-size:2rem;font-weight:bold;padding:18px;border-radius:10px;background:#fff3d6}table{width:100%;border-collapse:collapse;background:white}td,th{text-align:left;padding:12px;border-bottom:1px solid #ddd}.healthy{color:#12653a}.fault,.stale{color:#a51b26}.degraded{color:#8a5500}</style>
<h1>Example Realty service monitor</h1><p id="state" role="status">Waiting for supervised probes</p><p id="freshness"></p><table><thead><tr><th>Probe</th><th>Result</th><th>Latency</th><th>Failures</th></tr></thead><tbody id="targets"></tbody></table><h2>Recent failures</h2><ul id="failures"></ul><p>Independent laptop monitor. Five read-only probes every 15 seconds; 4-second deadlines. Two consecutive failures raise a fault. This is supervised demo monitoring. Keep this process and dashboard open.</p><p>When configured, pending-age monitoring covers one selected inquiry. There is no global actor index. No phone calls or bookings are made by this monitor.</p>
<script>let last=null;function paint(){const stale=!last||last.stale||!last.checkedAt||Date.now()-last.checkedAt>last.staleAfterMs||Date.now()<last.checkedAt;const status=stale?'stale':last.state;const el=document.getElementById('state');el.textContent=status.toUpperCase();el.className=status;document.getElementById('freshness').textContent=last&&last.checkedAt?'Last round: '+new Date(last.checkedAt).toISOString():'No completed round';}
function details(target){return (target.details||[]).map(d=>d.dependency+': '+d.code+(d.upstreamStatus?' '+d.upstreamStatus:'')).join('; ');}
async function refresh(){try{const r=await fetch('/status',{signal:AbortSignal.timeout(3000),cache:'no-store'});if(!r.ok)throw Error();last=await r.json();const rows=document.getElementById('targets');rows.replaceChildren();for(const target of last.targets){const tr=document.createElement('tr');for(const value of [target.id,target.reason+(details(target)?' / '+details(target):''),target.latencyMs+' ms',target.failures]){const td=document.createElement('td');td.textContent=String(value);tr.appendChild(td);}rows.appendChild(tr);}const failures=document.getElementById('failures');failures.replaceChildren();for(const failure of (last.recentFailures||[]).slice(-5).reverse()){const li=document.createElement('li');li.textContent=new Date(failure.checkedAt).toISOString()+' '+failure.id+': '+failure.reason+' '+details(failure)+(failure.requestId?' / request '+failure.requestId:'');failures.appendChild(li);}}catch{if(last)last.stale=true;}paint();}setInterval(paint,1000);setInterval(refresh,2000);refresh();</script></html>`;
}
export async function runMonitor({ once = false, rounds = Infinity, faultTarget = null } = {}) {
  const { config, targets } = await loadMonitor();
  const faultStartedAt = faultTarget ? Date.now() : null;
  if (faultTarget) {
    // A real refused socket on the monitor's loopback network boundary. No hosted service is disrupted.
    const target = targets.find(t => t.id === faultTarget);
    if (!target) throw new Error("Unknown isolated monitor fault target");
    target.url = "http://127.0.0.1:1/unreachable";
    delete target.token;
  }
  let states = [], lastRoundAt = null, stopped = false, firstFaultPublishedAt = null, recentFailures = [];
  const dir = new URL(".monitor/", root); await mkdir(dir, { recursive: true });
  const snapshot = () => ({ ...view(states, lastRoundAt, Date.now(), stopped), intervalMs: INTERVAL_MS, deadlineMs: DEADLINE_MS, faultInjection: faultTarget ? "isolated_monitor_connection_refusal" : null, faultStartedAt, firstFaultPublishedAt, recentFailures, coverage: process.env.MONITOR_INQUIRY ? "selected_inquiry" : "dependencies_only" });
  const persist = async () => {
    await writeFile(new URL("status.tmp.json", dir), JSON.stringify(snapshot(), null, 2) + "\n");
    await rename(new URL("status.tmp.json", dir), new URL("status.json", dir));
  };
  const server = once ? null : createServer((req, res) => {
    res.setHeader("cache-control", "no-store"); res.setHeader("x-content-type-options", "nosniff");
    // No CORS, mutations, credentials or externally supplied target URLs.
    const host = req.headers.host;
    if (host !== "127.0.0.1:" + config.port && host !== "localhost:" + config.port) { res.writeHead(403); res.end(); return; }
    if (req.method !== "GET") { res.writeHead(405); res.end(); return; }
    if (req.url === "/status") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(snapshot())); }
    else if (req.url === "/") { res.setHeader("content-type", "text/html; charset=utf-8"); res.setHeader("content-security-policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"); res.end(dashboard()); }
    else { res.writeHead(404); res.end(); }
  });
  if (server) await new Promise((resolve, reject) => { server.once("error", reject); server.listen(config.port, "127.0.0.1", resolve); });
  const abort = new AbortController();
  const stop = () => { stopped = true; abort.abort(); };
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  if (server) console.log("Supervised dashboard: http://127.0.0.1:" + config.port);
  try {
    for (let round = 0; round < rounds && !stopped; round++) {
      const started = Date.now();
      const samples = await Promise.all(targets.map(t => probe(t)));
      recentFailures = [...recentFailures, ...samples.filter(sample => !sample.ok)].slice(-20);
      states = samples.map(sample => advance(states.find(s => s.id === sample.id), sample));
      lastRoundAt = Date.now(); await persist();
      if (firstFaultPublishedAt === null && snapshot().state === "fault") {
        // Measure the non-log state after the complete round has been published,
        // rather than mistaking one failing probe's finish time for signal time.
        firstFaultPublishedAt = Date.now(); await persist();
      }
      console.log(JSON.stringify(snapshot()));
      if (once || round + 1 >= rounds) break;
      const { setTimeout } = await import("node:timers/promises");
      await setTimeout(Math.max(0, INTERVAL_MS - (Date.now() - started)), undefined, { signal: abort.signal }).catch(() => {});
    }
    return snapshot();
  } finally {
    // A one-shot result is a point-in-time check, never a running supervisor.
    stopped = true; await persist();
    process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
    if (server) await new Promise(resolve => server.close(resolve));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.some(arg => !["--once", "--fault-check"].includes(arg))) throw new Error("Use --once or --fault-check");
  runMonitor({ once: args.includes("--once"), rounds: args.includes("--fault-check") ? 3 : Infinity, faultTarget: args.includes("--fault-check") ? "crm_actor" : null }).then(result => {
    if (args.includes("--fault-check")) {
      const target = result.targets.find(t => t.id === "crm_actor");
      const detectedMs = result.firstFaultPublishedAt !== null && result.faultStartedAt !== null ? result.firstFaultPublishedAt - result.faultStartedAt : Infinity;
      const probeThresholdMs = target?.alertAt != null && result.faultStartedAt !== null ? target.alertAt - result.faultStartedAt : null;
      if (result.state !== "fault" || !target || detectedMs >= 60_000) process.exitCode = 1;
      console.log(JSON.stringify({ check: "isolated_connection_failure_detection", state: result.state, detectedMs, probeThresholdMs, measurement: "published_non_log_state" }));
    } else if (args.includes("--once") && result.state !== "healthy") process.exitCode = 1;
  }).catch(() => { console.error("Monitor failed. Check local configuration, credentials, network access and port availability."); process.exitCode = 1; });
}
