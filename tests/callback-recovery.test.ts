/**
 * Phase 7 regression tests for callback receipt recovery. Authored by OpenCode
 * via Telnyx. Initial policy/actor by OpenCode; later correctness work and
 * tests by Codex review.
 *
 * These tests run the actual InquiryActor against a fake Map storage that
 * implements the real SDK alarm signatures (setAlarm/getAlarm/deleteAlarm)
 * with the real SDK codec encode, vitest fake time at 2026-12-01T03:00:00Z,
 * a stubbed CRM fetch returning the canonical stored callback operation, and
 * afterEach restore of timers/globals/env. No em dashes are used in this file.
 *
 * OpenCode authored these tests but did not execute them; Codex owns
 * verification, hosted restart/duplicate-delivery and final acceptance.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InquiryActor } from "../tools-api/src/inquiry-actor";
import type { ActorContext } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/context";
import { encode } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/codec";
import { newInquiry, type InquiryState, type CallbackOperation } from "../shared/inquiry-state";
import { ASSISTANT_ID, MCP_AUDIENCE } from "../shared/platform";
import { createCallback, newCrmState } from "../shared/domain/crm";
import { CALLBACK_RECOVERY, armCallback } from "../shared/booking-recovery";
import { planAlarmWake } from "../shared/audit-maintenance";
import type { McpCredentialPayload } from "../shared/types";
import { createHash } from "node:crypto";

const NOW_ISO = "2026-12-01T03:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const LATER_ISO = "2026-12-01T03:00:01.000Z";
const CONTACT = { name: "Synthetic Caller", phone: "+12025550123" };
const REASON = "Need advisor rebooking after the original visit";
const ORIGINAL_ENV = { ...process.env };

interface FakeOps {
  kv: Map<string, unknown>;
  alarm: number | null;
  setAlarmCalls: number;
  deleteAlarmCalls: number;
  putFails?: boolean;
}

function system(ops: FakeOps, stored?: { crm?: ReturnType<typeof newCrmState> }): { actor: InquiryActor; credential: McpCredentialPayload; ops: FakeOps; crm: ReturnType<typeof newCrmState> } {
  const crm = stored?.crm ?? newCrmState(NOW_ISO);
  const binding = { inquiryId: "i_callback", assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "unit_call", channel: "phone_call", bookingEnabled: true, createdAt: NOW_MS / 1000 };
  if (!ops.kv.has("inquiry_v2")) ops.kv.set("inquiry_v2", newInquiry({ inquiryId: binding.inquiryId, initialized: true, binding }));
  const credential: McpCredentialPayload = { v: 1, iid: binding.inquiryId, aid: ASSISTANT_ID, aud: MCP_AUDIENCE, cid: binding.callControlId, agt: binding.agentTarget, be: true, iat: 1, exp: 2 };
  const storage = {
    get: async <T>(key: string): Promise<T | undefined> => {
      const v = ops.kv.get(key);
      return v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as T);
    },
    put: async (key: string, value: unknown): Promise<void> => {
      if (ops.putFails) { ops.putFails = false; throw new Error("storage_put_failed"); }
      encode(JSON.parse(JSON.stringify(value)));
      ops.kv.set(key, JSON.parse(JSON.stringify(value)));
    },
    setAlarm: async (when: number): Promise<void> => { ops.alarm = when; ops.setAlarmCalls++; },
    getAlarm: async (): Promise<number | null> => ops.alarm,
    deleteAlarm: async (): Promise<void> => { ops.alarm = null; ops.deleteAlarmCalls++; },
    delete: async (): Promise<boolean> => false,
    list: async (): Promise<Map<string, unknown>> => new Map(),
    deleteAll: async (): Promise<void> => {},
  };
  const ctx = { id: binding.inquiryId, storage } as unknown as ActorContext;
  const actor = new InquiryActor(ctx, {});
  return { actor, credential, ops, crm };
}

/** Persist a callback claim directly without going through locked proposal flow. */
function persistCallbackClaim(sys: ReturnType<typeof system>, relatedVisitId: string | null = null, contact = CONTACT, reason = REASON): CallbackOperation {
  const state = sys.ops.kv.get("inquiry_v2") as InquiryState;
  const id = "cbop_" + createHash("sha256").update(JSON.stringify({ inquiryId: state.inquiryId, relatedVisitId, contact, reason })).digest("hex").slice(0, 32);
  const operation: CallbackOperation = { id, contact, reason, relatedVisitId, result: null };
  state.callbacks[id] = operation;
  state.audit.push({ seq: state.audit.length + 1, at: NOW_MS / 1000, source: "policy:callback", purpose: "callback-claim", outcome: "ok", detail: "Persisted", operationId: id });
  if (state.maintenance) state.maintenance.auditHighWaterSeq = Math.max(state.maintenance.auditHighWaterSeq, state.audit[state.audit.length - 1].seq);
  armCallback(state, id, NOW_MS);
  sys.ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(state)));
  return operation;
}

/** Commit a canonical callback operation in the CRM and surface it. */
function commitCallback(sys: ReturnType<typeof system>, op: CallbackOperation, relatedVisitId: string | null = null): void {
  const result = createCallback(sys.crm, op.id, op.contact, op.reason, NOW_ISO, relatedVisitId);
  sys.crm = result.state;
}

/** Fetch stub returning the stored canonical CRM callback operation for one id. */
function fetchStored(sys: ReturnType<typeof system>): (url: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (url, _init) => {
    const u = new URL(String(url));
    if (!u.pathname.startsWith("/operations/")) return new Response("not found", { status: 404 });
    const id = decodeURIComponent(u.pathname.slice("/operations/".length));
    const stored = (sys.crm as unknown as { operations: Record<string, unknown> }).operations[id];
    if (!stored) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify(stored), { status: 200, headers: { "content-type": "application/json" } });
  };
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW_MS);
  process.env.CRM_SERVICE_TOKEN = "unit-crm-service";
});

afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks();
  for (const k of Object.keys(process.env)) if (!(k in ORIGINAL_ENV)) delete process.env[k];
  for (const [k, v] of Object.entries(ORIGINAL_ENV)) process.env[k] = v;
});

describe("Phase 7 callback recovery", () => {
  it("arms recovery with nextAt = now + 15s regardless of claim time", async () => {
    const sys = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(sys);
    const state = sys.ops.kv.get("inquiry_v2") as InquiryState;
    const recovery = state.callbacks[op.id]!.recovery!;
    expect(recovery).toBeDefined();
    // firstAt may remain historical but nextAt is now + 15s.
    expect(recovery.nextAt).toBe(NOW_MS + CALLBACK_RECOVERY.firstAfterMs);
    expect(recovery.attempts).toBe(0);
    expect(recovery.terminal).toBe(false);
  });

  it("recovers the original callback receipt from a fresh instance; only GET, never POST", async () => {
    const original = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(original);
    commitCallback(original, op, op.relatedVisitId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchStored(original));
    vi.setSystemTime(NOW_MS + 15_000);
    const reopened = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: original.ops.kv }, { crm: original.crm });
    fetchSpy.mockImplementation(fetchStored(reopened));
    await reopened.actor.alarm({ retryCount: 0, isRetry: false });
    const after = reopened.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).not.toBeNull();
    expect(after.callbacks[op.id]!.recovery!.terminal).toBe(true);
    expect(after.callbacks[op.id]!.recovery!.lastClassification).toBe("completed");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![1]?.method ?? "GET").toBe("GET");
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("/operations/" + op.id);
  });

  it("a duplicate early alarm re-arms without issuing a fetch and without advancing attempts", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
    const before = fetchSpy.mock.calls.length;
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    expect(fetchSpy.mock.calls.length).toBe(before);
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.recovery!.attempts).toBe(0);
    expect(base.ops.alarm).not.toBeNull();
    expect(base.ops.alarm!).toBeGreaterThan(NOW_MS);
  });

  it("rejects a wrong-kind receipt and keeps the callback pending", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const expectedHash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason, relatedVisitId: op.relatedVisitId })).digest("hex");
    const wrongKind = { kind: "booking", hash: expectedHash, result: { status: "confirmed", visit: { operationId: op.id, propertyId: "p", slotId: "s", advisorId: "a", contact: op.contact, createdAt: LATER_ISO, id: "v_wrongkind" } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(wrongKind), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("rejects a wrong-hash receipt and keeps the callback pending", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const wrongHash = { kind: "callback", hash: "wrong_hash", result: { status: "ok", callback: { id: "cb_" + op.id.slice(5), operationId: op.id, contact: op.contact, reason: op.reason, createdAt: LATER_ISO, relatedVisitId: op.relatedVisitId } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(wrongHash), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("rejects a wrong-contact receipt with hash mismatch and keeps pending", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const wrongContact = { name: "Imposter", phone: "+12025550999" };
    const hash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: wrongContact, reason: op.reason, relatedVisitId: op.relatedVisitId })).digest("hex");
    const wrongContactReceipt = { kind: "callback", hash, result: { status: "ok", callback: { id: "cb_" + op.id.slice(5), operationId: op.id, contact: wrongContact, reason: op.reason, createdAt: LATER_ISO, relatedVisitId: op.relatedVisitId } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(wrongContactReceipt), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("rejects a changed link (relatedVisitId always rejected)", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base, null);
    const changedLink = "visit_changedlink";
    const hash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason, relatedVisitId: changedLink })).digest("hex");
    const changed = { kind: "callback", hash, result: { status: "ok", callback: { id: "cb_" + op.id.slice(5), operationId: op.id, contact: op.contact, reason: op.reason, createdAt: LATER_ISO, relatedVisitId: changedLink } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(changed), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("rejects a malformed callback object and wraps the parse error as malformed_receipt", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const expectedHash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason, relatedVisitId: op.relatedVisitId })).digest("hex");
    // result.callback is a primitive; record() will throw DomainError, which
    // settleCallbackReceipt wraps into RecoveryLookupError(malformed_receipt).
    const malformed = { kind: "callback", hash: expectedHash, result: { status: "ok", callback: "not_an_object" } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(malformed), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("rejects an invalid createdAt date and keeps pending", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const expectedHash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason, relatedVisitId: op.relatedVisitId })).digest("hex");
    const bad = { kind: "callback", hash: expectedHash, result: { status: "ok", callback: { id: "cb_" + op.id.slice(5), operationId: op.id, contact: op.contact, reason: op.reason, createdAt: "not-a-date" } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(bad), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("rejects an invalid receipt id and keeps pending", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const expectedHash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason, relatedVisitId: op.relatedVisitId })).digest("hex");
    const bad = { kind: "callback", hash: expectedHash, result: { status: "ok", callback: { id: "", operationId: op.id, contact: op.contact, reason: op.reason, createdAt: LATER_ISO, relatedVisitId: op.relatedVisitId } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(bad), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("accepts the strict legacy hash ONLY when op.relatedVisitId===null and receipt omits relatedVisitId", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base, null);
    const legacyHash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason })).digest("hex");
    const legacy = { kind: "callback", hash: legacyHash, result: { status: "ok", callback: { id: "cb_" + op.id.slice(5), operationId: op.id, contact: op.contact, reason: op.reason, createdAt: LATER_ISO } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(legacy), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).not.toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastClassification).toBe("completed");
  });

  it("rejects the legacy hash when op.relatedVisitId===null but receipt has explicit null", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base, null);
    const legacyHash = createHash("sha256").update(JSON.stringify({ id: op.id, contact: op.contact, reason: op.reason })).digest("hex");
    const explicitNullReceipt = { kind: "callback", hash: legacyHash, result: { status: "ok", callback: { id: "cb_" + op.id.slice(5), operationId: op.id, contact: op.contact, reason: op.reason, createdAt: LATER_ISO, relatedVisitId: null } } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(explicitNullReceipt), { status: 200, headers: { "content-type": "application/json" } }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("malformed_receipt");
  });

  it("blocks recovery when service key is missing and re-arms bounded", async () => {
    delete process.env.CRM_SERVICE_TOKEN;
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("missing_credentials");
    expect(after.callbacks[op.id]!.recovery!.terminal).toBe(false);
    expect(after.callbacks[op.id]!.recovery!.attempts).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(base.ops.alarm).not.toBeNull();
  });

  it("exhausts at exactly five GET attempts into operator review and never POSTs", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    });
    for (let turn = 0; turn < 50; turn++) {
      const persisted = base.ops.kv.get("inquiry_v2") as InquiryState;
      const meta = persisted.callbacks[op.id]!.recovery!;
      if (meta.terminal) break;
      const due = planAlarmWake(persisted, persisted.callbacks[op.id]!.recovery!.nextAt + 1);
      if (!due) break;
      vi.setSystemTime(due.nextAt + 1);
      await base.actor.alarm({ retryCount: 0, isRetry: false });
    }
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    const meta = after.callbacks[op.id]!.recovery!;
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(meta.attempts).toBe(5);
    expect(meta.terminal).toBe(true);
    expect(meta.lastClassification).toBe("operator_review");
    expect(after.callbacks[op.id]!.result).toBeNull();
    for (const c of fetchSpy.mock.calls) {
      const init = c[1] as RequestInit | undefined;
      expect(init?.method ?? "GET").toBe("GET");
      expect(String(c[0])).toContain("/operations/");
    }
  });

  it("aborts within the 2-second deadline on a stalled response and re-arms bounded", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const op = persistCallbackClaim(base);
    let signal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    });
    vi.setSystemTime(NOW_MS + 15_000);
    const turn = base.actor.alarm({ retryCount: 0, isRetry: false });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(turn).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.callbacks[op.id]!.result).toBeNull();
    expect(after.callbacks[op.id]!.recovery!.lastFailure).toBe("deadline");
  });

  it("does at most one GET per recovery turn when multiple callbacks are pending", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    persistCallbackClaim(base, null, CONTACT, "first reason");
    persistCallbackClaim(base, null, { name: "Other", phone: "+12025550124" }, "second reason");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } }));
    const before = fetchSpy.mock.calls.length;
    const persisted = base.ops.kv.get("inquiry_v2") as InquiryState;
    const earliest = Object.entries(persisted.callbacks).map(([id, cb]) => ({ id, n: cb.recovery!.nextAt })).sort((a, b) => a.n - b.n || a.id.localeCompare(b.id))[0]!;
    vi.setSystemTime(earliest.n + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    expect(fetchSpy.mock.calls.length - before).toBe(1);
    expect(String(fetchSpy.mock.calls[before]![0])).toContain("/operations/" + earliest.id);
  });
});
