import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeEvent, observeHttp, correlation } from "../shared/observability";
import { newInquiry, type InquiryOperation } from "../shared/inquiry-state";
import { operationalStatus, inquiryOutcomes } from "../tools-api/src/operational-status";
import { advance, classify, validateResult, view, STALE_MS, probeDetails } from "../shared/monitor-core";
import crmHandler from "../demo-crm-api/src/index";
import contextHandler from "../context-api/src/index";
import { InquiryActor } from "../tools-api/src/inquiry-actor";
import type { ActorContext } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/context";
import { dependencyFailure } from "../shared/dependency-failure";
const before = { ...process.env };
beforeEach(() => { process.env.ADMIN_TOKEN = "unit-admin"; process.env.CRM_SERVICE_TOKEN = "unit-crm"; process.env.CRM_ADMIN_TOKEN = "unit-crm-admin"; process.env.MCP_TOKEN_KEY = "unit-signing"; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const name of ["ADMIN_TOKEN", "CRM_SERVICE_TOKEN", "CRM_ADMIN_TOKEN", "MCP_TOKEN_KEY"]) { if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; } });
const req = (query = "", auth = true) => new Request("https://tools.test/admin/observability" + query, { headers: auth ? { authorization: "Bearer unit-admin" } : {} });
function fixture() {
  let reads = 0;
  const env = { CONFIG: { get: async <T>() => ({ booking_enabled: false }) as T }, INQUIRY: { idFromName: () => ({ getDomain: async () => { reads++; return newInquiry(); }, probe: async () => { reads++; return { available: true as const }; } }) } };
  const fetcher: typeof fetch = async (_url, init) => { expect((init?.headers as Record<string, string>).authorization).toBe("Bearer unit-crm"); expect(init?.method).toBeUndefined(); return Response.json({ ready: true }); };
  return { env, fetcher, reads: () => reads };
}
describe("allowlisted, correlated observability", () => {
  it("classifies upstream HTTP, invalid JSON and deadlines without disclosing raw dependency errors", () => {
    expect(dependencyFailure(new Error('env KV get("config") failed: HTTP 503: Bearer private-token'))).toEqual({ code: "upstream_http", upstreamStatus: 503 });
    expect(dependencyFailure(new Error("HTTP 429 private-token"))).toEqual({ code: "upstream_http", upstreamStatus: 429 });
    expect(dependencyFailure(new Error("dependency deadline"))).toEqual({ code: "deadline" });
    expect(dependencyFailure(new SyntaxError("private-token"))).toEqual({ code: "invalid_json" });
    expect(dependencyFailure(new Error("private-token"))).toEqual({ code: "unavailable" });
  });
  it("excludes credentials, contacts, text, exceptions and attacker-supplied labels", () => {
    const event = safeEvent("tools-api", "tool_result", { inquiry_id: "i_demo", operation_id: "op_" + "a".repeat(32), tool: "create_site_visit", outcome: "pending", duration_ms: 12.6, contact: { name: "Private Caller", phone: "+12025550123" }, message: "Bearer private-secret", request_id: "private-secret", call_ref: "+12025550123", exception: new Error("private-secret") });
    expect(event).toMatchObject({ inquiry_id: "i_demo", outcome: "pending", duration_ms: 13, release: "phase8-observability-v1" });
    expect(JSON.stringify(event)).not.toMatch(/Private Caller|12025550123|private-secret|contact|message|exception|call_ref/);
    expect(safeEvent("tools-api", "tool_result", { tool: "Private Caller", outcome: "Bearer secret", duration_ms: NaN })).not.toHaveProperty("tool");
    expect(correlation("call-123")).toHaveLength(24); expect(correlation("call-123")).toBe(correlation("call-123")); expect(correlation()).toBeUndefined();
  });
  it("records classified CRM failures without private URLs or raw upstream responses", () => {
    const fields = { crm_action: "catalog_search", attempt: 1, upstream_status: 503, retrying: true, reason: "upstream_http", url: "https://private.test/?token=secret", message: "private contact", body: "Bearer secret" };
    const event = safeEvent("tools-api", "crm_request_failed", fields);
    expect(event).toMatchObject({ crm_action: "catalog_search", attempt: 1, upstream_status: 503, retrying: true, reason: "upstream_http" });
    expect(JSON.stringify(event)).not.toMatch(/private|secret|url|message|body/);
    const invalid = safeEvent("tools-api", "crm_request_failed", { crm_action: "private caller", attempt: 50, upstream_status: 200 });
    expect(invalid).not.toHaveProperty("crm_action"); expect(invalid).not.toHaveProperty("attempt"); expect(invalid).not.toHaveProperty("upstream_status");
  });
  it("returns a safe request failure and a correlation ID without logging exception text", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const response = await observeHttp("tools-api", async () => { throw new Error("Bearer private-secret"); });
    expect(response.status).toBe(503); expect(response.headers.get("x-request-id")).toMatch(/^[a-f0-9-]{36}$/);
    expect(await response.text()).toBe('{"error":"service_unavailable"}'); expect(log.mock.calls.flat().join()).not.toContain("private-secret");
  });
});
describe("bounded protected readiness and selected-inquiry outcomes", () => {
  it("probes inquiry storage once without reading legacy keys or writing a fixture", async () => {
    const get = vi.fn(async () => undefined), put = vi.fn();
    const actor = new InquiryActor({ id: "probe", storage: { get, put } } as unknown as ActorContext, {});
    expect(await actor.probe()).toEqual({ available: true }); expect(get).toHaveBeenCalledTimes(1); expect(get).toHaveBeenCalledWith("inquiry_v2"); expect(put).not.toHaveBeenCalled();
  });
  it("denies missing auth before dependency access", async () => {
    const f = fixture(); const response = await operationalStatus(req("", false), f.env, f.fetcher);
    expect(response.status).toBe(401); expect(response.headers.get("cache-control")).toBe("no-store"); expect(f.reads()).toBe(0);
  });
  it("checks real dependency boundaries, including authenticated CRM, when booking is disabled", async () => {
    const f = fixture(); const response = await operationalStatus(req(), f.env, f.fetcher);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ready: true, bookingEnabled: false, application: { scope: "not_selected", automaticRecovery: true, recoveryMode: "booking_receipt_lookup_only", callbackAutomaticRecovery: true } }); expect(f.reads()).toBe(1);
  });
  it("rejects malformed scope and unavailable keys before fetching", async () => {
    const f = fixture(); expect((await operationalStatus(req("?inquiry=other"), f.env, f.fetcher)).status).toBe(400);
    delete process.env.CRM_SERVICE_TOKEN;
    expect((await operationalStatus(req(), f.env, f.fetcher)).status).toBe(503); expect(f.reads()).toBe(0);
  });
  it("never reports ready on HTTP errors, malformed CRM output or malformed KV", async () => {
    for (const response of [Response.json({ error: "unauthorized" }, { status: 401 }), Response.json({ ready: "true" }), Response.json({ unrelated: true })]) {
      const f = fixture(); expect((await operationalStatus(req(), f.env, async () => response)).status).toBe(503);
    }
    const f = fixture(); f.env.CONFIG.get = async <T>() => ({ booking_enabled: "true" }) as T;
    expect((await operationalStatus(req(), f.env, f.fetcher)).status).toBe(503);
  });
  it("exposes only the failed dependency's sanitized error and does not invent deadlines for unfinished work", async () => {
    const f = fixture(); f.env.CONFIG.get = async () => { throw new Error('env KV get("config") failed: HTTP 429: Bearer private-token'); };
    f.env.INQUIRY.idFromName = () => ({ getDomain: () => new Promise(() => {}), probe: () => new Promise(() => {}) });
    const response = await operationalStatus(req(), f.env, f.fetcher), body = await response.json();
    expect(response.status).toBe(503); expect(body.dependencyErrors).toEqual({ kv: { code: "upstream_http", upstreamStatus: 429 } });
    expect(JSON.stringify(body)).not.toContain("private-token");
  });
  it("stops waiting for stalled KV or actor work", async () => {
    vi.useFakeTimers(); const f = fixture(); f.env.CONFIG.get = () => new Promise(() => {});
    const work = operationalStatus(req(), f.env, f.fetcher, 100);
    await vi.advanceTimersByTimeAsync(101); expect((await work).status).toBe(503);
  });
  it("exposes aged pending state and incomplete timing honestly, without private state", () => {
    const state = newInquiry();
    state.operations = { op_one: { state: "pending", request: { operationId: "op_one", contact: { name: "Private Caller", phone: "+12025550123" } } } as InquiryOperation, op_two: { state: "confirmed", request: { operationId: "op_two" } } as InquiryOperation };
    state.audit = [{ at: 10, seq: 1, source: "policy:booking", purpose: "dispatch-claim", operationId: "op_one", outcome: "ok", detail: "Durable dispatch claim" }];
    const summary = inquiryOutcomes(state, 71_000);
    expect(summary).toMatchObject({ counts: { pending: 1, confirmed: 1 }, oldestPendingAgeMs: 61_000, operatorReview: true });
    expect(JSON.stringify(summary)).not.toMatch(/Private|phone|contact/);
    state.audit = []; expect(inquiryOutcomes(state).oldestPendingAgeMs).toBeNull(); expect(inquiryOutcomes(state).operatorReview).toBe(true);
  });
  it("bounds and authenticates the CRM readiness alias", async () => {
    let reads = 0;
    const env = { CRM: { idFromName: () => ({ getStatus: async () => { reads++; return { agency: "Example", epoch: "2026-12-02" }; } }) } } as unknown as Parameters<typeof crmHandler.fetch>[1];
    expect((await crmHandler.fetch(new Request("https://crm.test/health/ready"), env)).status).toBe(401); expect(reads).toBe(0);
    expect((await crmHandler.fetch(new Request("https://crm.test/health/ready", { headers: { authorization: "Bearer unit-crm" } }), env)).status).toBe(200);
  });
  it("does not return unconditional success from context readiness", async () => {
    const env = {} as Parameters<typeof contextHandler.fetch>[1];
    expect((await contextHandler.fetch(new Request("https://context.test/health/ready"), env)).status).toBe(401);
    expect((await contextHandler.fetch(new Request("https://context.test/health/live"), env)).status).toBe(200);
  });
});
describe("independent monitor threshold, freshness and safe result classification", () => {
  it("projects only known dependency classifications and numeric statuses for the visual monitor", () => {
    expect(probeDetails({ dependencyErrors: { kv: { code: "upstream_http", upstreamStatus: 429, message: "Bearer private-token" }, private: { code: "unavailable" } } })).toEqual([{ dependency: "kv", code: "upstream_http", upstreamStatus: 429 }]);
    expect(probeDetails({ dependencyError: { code: "private-token", upstreamStatus: 503 } })).toEqual([]);
    expect(probeDetails({ dependencyError: { code: "deadline", upstreamStatus: "503" } })).toEqual([{ dependency: "kv", code: "deadline" }]);
  });
  const sample = (ok: boolean, at: number) => ({ id: "crm", ok, checkedAt: at, reason: ok ? "ok" : "network_unavailable", latencyMs: 1 });
  it("raises a fault after two consecutive failures, resets on recovery and rearms for a later incident", () => {
    const first = advance(undefined, sample(false, 1000)); expect(view([first], 1000, 1000).state).toBe("degraded");
    const second = advance(first, sample(false, 16_000)); expect(view([second], 16_000, 16_000).state).toBe("fault"); expect(second.alertAt! - second.firstFailureAt!).toBe(15_000);
    const recovered = advance(second, sample(true, 31_000)); expect(recovered.failures).toBe(0); expect(view([recovered], 31_000, 31_000).state).toBe("healthy");
    const again = advance(recovered, sample(false, 46_000)); expect(again.firstFailureAt).toBe(46_000); expect(again.alertAt).toBeNull();
  });
  it("cannot remain healthy when the supervisor stops, data ages or its clock moves backwards", () => {
    const state = advance(undefined, sample(true, 1000));
    expect(view([state], 1000, 1001, true).state).toBe("stale"); expect(view([state], 1000, 1001 + STALE_MS).state).toBe("stale"); expect(view([state], 1000, 999).state).toBe("stale"); expect(view([], null, 1000).state).toBe("stale");
  });
  it("classifies dependency/auth/malformed-tool failures without recording error messages", () => {
    expect(validateResult("ready", 503, { ready: true })).toBe("http_503"); expect(validateResult("ready", 200, { ready: false })).toBe("not_ready");
    expect(validateResult("ready", 200, { ready: true, application: { operatorReview: true } })).toBe("pending_operator_review");
    expect(validateResult("tools", 200, { result: { tools: [] } })).toBe("malformed_mcp_result");
    expect(validateResult("auth_denial", 200, { error: { code: -32001 } })).toBeNull(); expect(validateResult("auth_denial", 200, { result: {} })).toBe("mcp_auth_boundary_failed");
    expect(classify(new DOMException("Bearer private-secret", "TimeoutError"))).toBe("deadline"); expect(classify(new Error("Bearer private-secret"))).toBe("network_unavailable");
  });
});
describe("admin maintenance route negative guards", () => {
  const ORIGIN = "https://tools-api-5531d4c9-d.telnyxcompute.com";
  const originalEnv = { ...process.env };
  beforeEach(() => { process.env.ADMIN_TOKEN = "unit-admin"; });
  afterEach(() => { for (const k of ["ADMIN_TOKEN"]) { if (originalEnv[k] === undefined) delete process.env[k]; else process.env[k] = originalEnv[k]; } });
  function maintenanceEnv() {
    let stubCalls = 0;
    const INQUIRY = { idFromName: (_id: string) => { stubCalls++; return { getMaintenanceStatus: async () => ({}), requestMaintenance: async () => ({ accepted: true, reason: "scheduled" }), getDomain: async () => ({ initialized: true }), getStatus: async () => ({}), getAudit: async () => [], probe: async () => ({ available: true as const }), recordToolAccess: async () => ({ accessCount: 0, lastToolAt: 0 }) }; } };
    return { env: { INQUIRY, CONFIG: { get: async () => null } } as unknown as Parameters<(typeof import("../tools-api/src/index"))["default"]["fetch"]>[1], stubCalls: () => stubCalls };
  }
  it("denies maintenance route 401 with no-store and never calls idFromName before auth", async () => {
    const handler = (await import("../tools-api/src/index")).default;
    const f = maintenanceEnv();
    const response = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/i_demo/maintenance"), f.env);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(f.stubCalls()).toBe(0);
  });
  it("rejects a malformed inquiry id before idFromName with 400 no-store", async () => {
    const handler = (await import("../tools-api/src/index")).default;
    const f = maintenanceEnv();
    const response = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/not-valid/maintenance", { headers: { authorization: "Bearer unit-admin" } }), f.env);
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(f.stubCalls()).toBe(0);
  });
  it("returns 405 no-store with GET/POST allow for an unsupported maintenance method", async () => {
    const handler = (await import("../tools-api/src/index")).default;
    const f = maintenanceEnv();
    const response = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/i_demo/maintenance", { method: "DELETE", headers: { authorization: "Bearer unit-admin" } }), f.env);
    expect(response.status).toBe(405);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("allow")).toBe("GET,POST");
  });
});
