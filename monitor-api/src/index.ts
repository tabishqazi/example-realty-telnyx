import { verifyBearer } from "../../shared/auth";
import { CRM_BASE_URL, TOOLS_BASE_URL } from "../../shared/platform";
import { DEADLINE_MS, INTERVAL_MS, STALE_MS } from "../../shared/monitor-core";
import { probe, type ProbeTarget } from "../../shared/monitor-probe";
import { monitorPage } from "./page";

const CONTEXT_BASE_URL = "https://context-api-9fcda019-5.telnyxcompute.com";
const INQUIRY = /^i_[A-Za-z0-9_-]{1,100}$/;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
function json(value: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return Response.json(value, { status, headers: { ...HEADERS, ...extra } });
}

export function monitorTargets(inquiry?: string): ProbeTarget[] {
  return [
    { id: "context_dependencies", url: CONTEXT_BASE_URL + "/admin/probe", kind: "ready", token: process.env.ADMIN_TOKEN },
    { id: "tools_dependencies", url: TOOLS_BASE_URL + "/admin/observability" + (inquiry ? "?inquiry=" + encodeURIComponent(inquiry) : ""), kind: "ready", token: process.env.ADMIN_TOKEN },
    { id: "crm_actor", url: CRM_BASE_URL + "/health/ready", kind: "ready", token: process.env.CRM_SERVICE_TOKEN },
    { id: "mcp_schema", url: TOOLS_BASE_URL + "/mcp", kind: "tools", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
    { id: "mcp_auth_boundary", url: TOOLS_BASE_URL + "/mcp", kind: "auth_denial", body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_service_status", arguments: {} } } },
  ];
}

export async function handleMonitor(req: Request, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
  if (url.pathname === "/health/live") return json({ alive: true, service: "monitor-api" });
  if (url.pathname === "/") return monitorPage();
  if (url.pathname !== "/api/status") return json({ error: "not_found" }, 404);
  if (!verifyBearer(req.headers.get("authorization"), [{ token: process.env.MONITOR_TOKEN, scope: "service" }]).ok) {
    return json({ error: "unauthorized" }, 401);
  }
  const inquiry = url.searchParams.get("inquiry") ?? undefined;
  if ([...url.searchParams.keys()].some(key => key !== "inquiry") || url.searchParams.getAll("inquiry").length > 1 || (inquiry !== undefined && !INQUIRY.test(inquiry))) {
    return json({ error: "invalid_scope" }, 400);
  }
  if (!process.env.ADMIN_TOKEN || !process.env.CRM_SERVICE_TOKEN) return json({ error: "monitor_not_configured" }, 503);
  const targets = await Promise.all(monitorTargets(inquiry).map(target => probe(target, fetcher)));
  return json({
    state: targets.every(target => target.ok) ? "healthy" : "degraded", checkedAt: Date.now(), targets,
    intervalMs: INTERVAL_MS, deadlineMs: DEADLINE_MS, staleAfterMs: STALE_MS,
    execution: "browser_supervised", coverage: inquiry ? "selected_inquiry" : "dependencies_only",
    history: "per_browser_session", independentProvider: false,
  });
}

export default {
  async fetch(req: Request): Promise<Response> {
    try { return await handleMonitor(req); }
    catch { return json({ error: "monitor_unavailable" }, 503); }
  },
};
