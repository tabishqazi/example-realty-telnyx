// Codex-authored Phase 8. Logs are an allowlisted projection, never request data.
import { createHash, randomUUID } from "node:crypto";
export const OBSERVABILITY_RELEASE = "phase8-observability-v1";
export type Service = "tools-api" | "context-api" | "demo-crm-api";
const TOOLS = new Set(["get_service_status", "search_properties", "get_property_details", "get_visit_slots", "prepare_visit", "confirm_visit_proposal", "create_site_visit", "get_visit_operation_status", "request_advisor_callback"]);
const OUTCOMES = new Set(["ok", "error", "rejected", "pending", "confirmed", "matched", "no_match", "facts", "available", "no_slots", "prepared", "accepted", "ambiguous", "acknowledged", "unauthorized", "unavailable", "injected"]);
const REASONS = new Set(["invalid-json", "non-init-event", "config-malformed", "config-unavailable-or-deadline", "actor-initialize-failed", "credential-keys-missing", "credential-prepare-failed", "invalid_input", "no_match", "unknown_fact", "invalid_transition", "stale_proposal", "expired_proposal", "confirmation_required", "slot_unavailable", "conflict", "unauthorized", "dependency_failure", "unsupported-channel", "missing-call-control-id", "wrong-assistant", "missing-agent-target", "deadline", "upstream_http", "invalid_json", "unavailable"]);
export function correlation(value?: string): string | undefined { return value ? createHash("sha256").update(value).digest("hex").slice(0, 24) : undefined; }
export function safeEvent(service: Service, event: "http_request" | "tool_result" | "context_init" | "injected_ack_discard" | "crm_request_failed", fields: Record<string, unknown> = {}) {
  const out: Record<string, unknown> = { at: new Date().toISOString(), service, release: OBSERVABILITY_RELEASE, event };
  for (const name of ["duration_ms", "signature_ms", "config_ms", "actor_ms", "http_status"]) {
    const value = fields[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[name] = Math.round(value);
  }
  for (const name of ["request_id", "call_ref"]) if (typeof fields[name] === "string" && /^[a-f0-9-]{16,64}$/.test(fields[name] as string)) out[name] = fields[name];
  if (typeof fields.inquiry_id === "string" && /^i_[A-Za-z0-9_-]{1,100}$/.test(fields.inquiry_id)) out.inquiry_id = fields.inquiry_id;
  if (typeof fields.operation_id === "string" && /^op_[a-f0-9]{16,64}$/.test(fields.operation_id)) out.operation_id = fields.operation_id;
  if (typeof fields.tool === "string" && TOOLS.has(fields.tool)) out.tool = fields.tool;
  if (typeof fields.outcome === "string" && OUTCOMES.has(fields.outcome)) out.outcome = fields.outcome;
  if (typeof fields.reason === "string" && REASONS.has(fields.reason)) out.reason = fields.reason;
  for (const name of ["credential_prepared", "booking_enabled", "already_initialized"]) if (typeof fields[name] === "boolean") out[name] = fields[name];
  if (event === "crm_request_failed") {
    if (["catalog_search", "property_read", "availability_read", "operation_read", "booking_write", "callback_write"].includes(String(fields.crm_action))) out.crm_action = fields.crm_action;
    if (fields.attempt === 1 || fields.attempt === 2) out.attempt = fields.attempt;
    if (Number.isInteger(fields.upstream_status) && Number(fields.upstream_status) >= 400 && Number(fields.upstream_status) <= 599) out.upstream_status = fields.upstream_status;
    if (typeof fields.retrying === "boolean") out.retrying = fields.retrying;
  }
  return out;
}
export function logEvent(service: Service, event: Parameters<typeof safeEvent>[1], fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify(safeEvent(service, event, fields)));
}
export async function observeHttp(service: Service, work: () => Promise<Response>): Promise<Response> {
  const start = performance.now(), requestId = randomUUID();
  let response: Response;
  try { response = await work(); } catch {
    response = new Response(JSON.stringify({ error: "service_unavailable" }), { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
  logEvent(service, "http_request", { request_id: requestId, http_status: response.status, duration_ms: performance.now() - start });
  response.headers.set("x-request-id", requestId);
  return response;
}
