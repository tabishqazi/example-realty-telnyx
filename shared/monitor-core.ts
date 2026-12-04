// Shared by the external supervisor and deterministic policy tests. No credentials here.
export const INTERVAL_MS = 15_000;
export const DEADLINE_MS = 4_000;
export const STALE_MS = 35_000;
export interface ProbeDetail { dependency: string; code: string; upstreamStatus?: number }
export function probeDetails(data: unknown): ProbeDetail[] {
  if (!data || typeof data !== "object") return [];
  const object = data as Record<string, unknown>;
  const source = object.dependencyErrors && typeof object.dependencyErrors === "object" ? { ...object.dependencyErrors } as Record<string, unknown> : {};
  if (object.dependencyError) source.kv = object.dependencyError;
  const result: ProbeDetail[] = [];
  for (const [dependency, value] of Object.entries(source)) {
    if (!["kv", "inquiryActor", "authenticatedCrm", "shared_actor"].includes(dependency) || !value || typeof value !== "object") continue;
    const detail = value as Record<string, unknown>;
    if (!["deadline", "upstream_http", "invalid_json", "unavailable", "invalid_config"].includes(detail.code as string)) continue;
    result.push({ dependency, code: detail.code as string, ...(typeof detail.upstreamStatus === "number" && Number.isInteger(detail.upstreamStatus) && detail.upstreamStatus >= 400 && detail.upstreamStatus <= 599 ? { upstreamStatus: detail.upstreamStatus } : {}) });
  }
  return result;
}
export interface Sample { id: string; ok: boolean; latencyMs: number; reason: string; checkedAt: number }
export interface TargetState extends Sample { failures: number; firstFailureAt: number | null; alertAt: number | null }
export function advance(previous: TargetState | undefined, sample: Sample): TargetState {
  const failures = sample.ok ? 0 : (previous?.failures ?? 0) + 1;
  return { ...sample, failures, firstFailureAt: sample.ok ? null : previous?.firstFailureAt ?? sample.checkedAt, alertAt: failures < 2 ? null : previous?.alertAt ?? sample.checkedAt };
}
export function view(states: TargetState[], lastRoundAt: number | null, now: number, stopped = false) {
  const stale = stopped || lastRoundAt === null || now - lastRoundAt > STALE_MS || now < lastRoundAt;
  return { state: stale ? "stale" : states.some(s => s.failures >= 2) ? "fault" : states.some(s => !s.ok) ? "degraded" : "healthy", stale, checkedAt: lastRoundAt, staleAfterMs: STALE_MS, targets: states };
}
export function classify(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError" ? "deadline" : "network_unavailable";
}
export function validateResult(kind: string, status: number, data: unknown): string | null {
  const o = data && typeof data === "object" ? data as Record<string, unknown> : {};
  if (status !== 200) return "http_" + status;
  if (kind === "ready") {
    if (o.ready !== true) return "not_ready";
    const app = o.application as { operatorReview?: unknown } | undefined;
    return app?.operatorReview === true ? "pending_operator_review" : null;
  }
  const result = o.result as { tools?: { name?: unknown }[] } | undefined;
  if (kind === "tools") {
    const names = ["get_service_status", "search_properties", "get_property_details", "get_visit_slots", "prepare_visit", "confirm_visit_proposal", "create_site_visit", "get_visit_operation_status", "request_advisor_callback"];
    return result && Array.isArray(result.tools) && names.every(name => result.tools!.some(t => t.name === name)) ? null : "malformed_mcp_result";
  }
  if (kind === "auth_denial") return (o.error as { code?: unknown } | undefined)?.code === -32001 && !o.result ? null : "mcp_auth_boundary_failed";
  return "invalid_probe_kind";
}
