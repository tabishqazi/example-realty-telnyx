// Read-only operational probes. No new actor state, CRM writes or credentials issued.
import { verifyBearer } from "../../shared/auth";
import { within } from "../../shared/deadline";
import { CRM_BASE_URL } from "../../shared/platform";
import { OBSERVABILITY_RELEASE } from "../../shared/observability";
import type { InquiryState } from "../../shared/inquiry-state";
import { dependencyFailure, type DependencyFailure } from "../../shared/dependency-failure";
import { projectMaintenance, type SafePhase } from "../../shared/audit-maintenance";
interface Env {
  CONFIG: { get<T>(key: string, opts: { type: "json" }): Promise<T | null> };
  INQUIRY: { idFromName(id: string): { getDomain(): Promise<InquiryState>; probe(): Promise<{ available: true }> } };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
export function inquiryOutcomes(state: InquiryState, now = Date.now()) {
  const counts = { confirmed: 0, rejected: 0, pending: 0, dispatching: 0, callbackPending: 0, callbackAcknowledged: 0 };
  const unresolved: { operationId: string; kind: "booking" | "callback"; ageMs: number | null }[] = [];
  function due(id: string, kind: "booking" | "callback", purpose: string) {
    const first = state.audit.find(e => e.operationId === id && e.purpose === purpose);
    unresolved.push({ operationId: id, kind, ageMs: first && Number.isFinite(first.at) ? Math.max(0, now - first.at * 1000) : null });
  }
  for (const op of Object.values(state.operations)) {
    counts[op.state]++;
    if (op.state === "pending" || op.state === "dispatching") due(op.request.operationId, "booking", "dispatch-claim");
  }
  for (const op of Object.values(state.callbacks)) {
    if (op.result) counts.callbackAcknowledged++; else { counts.callbackPending++; due(op.id, "callback", "callback-claim"); }
  }
  const recovery = Object.values(state.operations).map(op => op.recovery).filter(meta => !!meta);
  const callbackRecovery = Object.values(state.callbacks).map(cb => cb.recovery).filter(meta => !!meta);
  const m = state.maintenance;
  // Phase/failure strings are runtime-allowlisted through projectMaintenance so
  // malformed stored text never yields raw bytes/hash/objectKey or arbitrary text.
  const view = projectMaintenance(state, { pending: counts.callbackPending, completed: counts.callbackAcknowledged, operatorReview: recovery.some(meta => meta.lastClassification === "operator_review") || callbackRecovery.some(meta => meta.lastClassification === "operator_review") ? 1 : 0 });
  const safePhase: SafePhase = view.archive.phase;
  return { scope: "selected_inquiry", counts, unresolved, oldestPendingAgeMs: unresolved.some(op => op.ageMs === null) ? null : Math.max(0, ...unresolved.map(op => op.ageMs!)), operatorReview: recovery.some(meta => meta.lastClassification === "operator_review") || callbackRecovery.some(meta => meta.lastClassification === "operator_review") || unresolved.some(op => op.ageMs === null || op.ageMs >= 60_000), automaticRecovery: true, recoveryMode: "booking_receipt_lookup_only", callbackAutomaticRecovery: true, scheduledRecoveries: recovery.filter(meta => !meta.terminal).length + callbackRecovery.filter(meta => !meta.terminal).length, recoveryOperatorReview: recovery.filter(meta => meta.lastClassification === "operator_review").length + callbackRecovery.filter(meta => meta.lastClassification === "operator_review").length, archive: m ? { enabled: view.archive.enabled, cursor: view.archive.cursor, highWaterSeq: view.archive.highWaterSeq, hasPending: view.archive.hasPending, phase: safePhase, terminal: view.archive.terminal, operatorReview: view.archive.operatorReview, lastManifestCommitted: view.archive.lastManifestCommitted, nextAt: view.archive.nextAt, gap: view.archive.gap, attempts: view.archive.attempts } : { enabled: false, cursor: 0, highWaterSeq: 0, hasPending: false, phase: "idle" as SafePhase, terminal: false, operatorReview: false, lastManifestCommitted: false }, retention: m ? { available: view.retention.available, prunedThroughSeq: view.retention.prunedThroughSeq, prunedCount: view.retention.prunedCount, highWaterSeq: view.retention.highWaterSeq, nextDueAt: view.retention.nextDueAt } : { available: false, prunedThroughSeq: null, prunedCount: 0, highWaterSeq: null, nextDueAt: null } };
}
export async function operationalStatus(req: Request, env: Env, fetcher: typeof fetch = fetch, deadline = 2500): Promise<Response> {
  if (!verifyBearer(req.headers.get("authorization"), [{ token: process.env.ADMIN_TOKEN, scope: "admin" }]).ok) return json({ error: "unauthorized" }, 401);
  const url = new URL(req.url), selected = url.searchParams.get("inquiry");
  if (selected && !/^i_[A-Za-z0-9_-]{1,100}$/.test(selected)) return json({ error: "invalid_inquiry_id" }, 400);
  const started = performance.now();
  const dependencies = { kv: "pending", inquiryActor: "pending", authenticatedCrm: "pending" };
  const dependencyErrors: Partial<Record<keyof typeof dependencies, DependencyFailure>> = {};
  async function checked<T>(key: keyof typeof dependencies, work: Promise<T>): Promise<T> {
    try { const value = await work; dependencies[key] = "ok"; return value; }
    catch (error) { dependencies[key] = "unavailable"; dependencyErrors[key] = dependencyFailure(error); throw new Error("dependency"); }
  }
  try {
    if (!process.env.CRM_SERVICE_TOKEN || !process.env.MCP_TOKEN_KEY) throw new Error("configuration");
    const checks = await within(Promise.all([
      checked("kv", env.CONFIG.get<{ booking_enabled: boolean }>("config", { type: "json" })),
      checked("inquiryActor", selected ? env.INQUIRY.idFromName(selected).getDomain() : env.INQUIRY.idFromName("i_dependency_probe").probe().then(result => { if (result.available !== true) throw new Error("actor_shape"); return null; })),
      checked("authenticatedCrm", (async () => {
        const r = await fetcher(CRM_BASE_URL + "/health/ready", { headers: { authorization: "Bearer " + process.env.CRM_SERVICE_TOKEN }, signal: AbortSignal.timeout(deadline) });
        if (!r.ok) throw new Error("crm");
        const p = await r.json() as { ready?: unknown };
        if (p.ready !== true) throw new Error("crm_shape");
      })()),
    ]), deadline);
    if (typeof checks[0]?.booking_enabled !== "boolean") { dependencies.kv = "malformed"; dependencyErrors.kv = { code: "invalid_config" }; throw new Error("config"); }
    if (selected && !checks[1]?.initialized) return json({ error: "inquiry_not_found" }, 404);
    return json({ ready: true, service: "tools-api", release: OBSERVABILITY_RELEASE, checkedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started), dependencies, bookingEnabled: checks[0].booking_enabled, application: checks[1] ? inquiryOutcomes(checks[1]) : { scope: "not_selected", automaticRecovery: true, recoveryMode: "booking_receipt_lookup_only", callbackAutomaticRecovery: true } });
  } catch (error) {
    if (error instanceof Error && error.message === "dependency deadline") for (const key of Object.keys(dependencies) as Array<keyof typeof dependencies>) if (dependencies[key] === "pending") dependencyErrors[key] = { code: "deadline" };
    return json({ ready: false, service: "tools-api", release: OBSERVABILITY_RELEASE, checkedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started), dependencies, dependencyErrors, error: "dependency_unavailable_or_deadline" }, 503);
  }
}
