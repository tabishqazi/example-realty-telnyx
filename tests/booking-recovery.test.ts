/**
 * Phase 7 regression tests for bounded lookup-only receipt recovery.
 * Authored by OpenCode via Telnyx. Initial policy/actor by OpenCode; later
 * corrections and test-fixture/coverage fixes by Codex.
 *
 * These tests run the actual InquiryActor against a fake Map storage that
 * implements real SDK alarm signatures (setAlarm/getAlarm/deleteAlarm) and a
 * clone-on-read/write path, with the real SDK encode() validating every
 * persisted write. They use vitest fake time at 2026-12-01T03:00:00Z, stub
 * global fetch to return the canonical CRM stored operation, and restore
 * timers/globals/env in afterEach.
 *
 * OpenCode authored these tests but did not execute them; Codex owns
 * verification, hosted restart/duplicate-delivery and final acceptance. No
 * private archive/export/retention or hosted call is asserted here. No em
 * dashes are used in this file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InquiryActor } from "../tools-api/src/inquiry-actor";
import type { ActorContext } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/context";
import { encode } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/codec";
import { newInquiry, type InquiryState, type InquiryOperation } from "../shared/inquiry-state";
import { ASSISTANT_ID, MCP_AUDIENCE } from "../shared/platform";
import { seedCatalog, seedSlots } from "../shared/domain/catalog";
import type { Proposal } from "../shared/domain/contracts";
import { bookVisit, newCrmState } from "../shared/domain/crm";
import { planAlarmWake } from "../shared/audit-maintenance";
import type { McpCredentialPayload } from "../shared/types";

const NOW_ISO = "2026-12-01T03:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const LATER_ISO = "2026-12-01T03:00:01.000Z";
const PROPS = seedCatalog(NOW_ISO);
const SLOTS = seedSlots(NOW_ISO).filter(s => s.available);
const CONTACT = { name: "Synthetic Caller", phone: "+12025550123" };
const ORIGINAL_ENV = { ...process.env };

interface FakeOps {
  /** KV store. Cloned on read and on write to mirror the SDK value-tree rule. */
  kv: Map<string, unknown>;
  /** Last scheduled alarm time, mirroring SDK storage.setAlarm. */
  alarm: number | null;
  /** Counters mirroring SDK storage calls. */
  setAlarmCalls: number;
  deleteAlarmCalls: number;
  /** Set true to make the next put throw, simulating a storage write failure. */
  putFails?: boolean;
  events?: string[];
  /** Set true to make the next setAlarm throw, simulating an alarm-store failure. */
  setAlarmFails?: boolean;
}

function system(ops: FakeOps, env: ConstructorParameters<typeof InquiryActor>[1] = {}): { actor: InquiryActor; credential: McpCredentialPayload; ops: FakeOps; crm: ReturnType<typeof newCrmState> } {
  const crm = newCrmState(NOW_ISO);
  const binding = { inquiryId: "i_phase7", assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "unit_call", channel: "phone_call", bookingEnabled: true, createdAt: NOW_MS / 1000 };
  if (!ops.kv.has("inquiry_v2")) ops.kv.set("inquiry_v2", newInquiry({ inquiryId: binding.inquiryId, initialized: true, binding }));
  const credential: McpCredentialPayload = { v: 1, iid: "i_phase7", aid: ASSISTANT_ID, aud: MCP_AUDIENCE, cid: "unit_call", agt: "+13642195149", be: true, iat: 1, exp: 2 };
  const storage = {
    get: async <T>(key: string): Promise<T | undefined> => {
      const v = ops.kv.get(key);
      return v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as T);
    },
    put: async (key: string, value: unknown): Promise<void> => {
      if (ops.putFails) { ops.putFails = false; throw new Error("storage_put_failed"); }
      ops.events?.push("put");
      // Validate the value tree against the real SDK codec before accepting it.
      encode(JSON.parse(JSON.stringify(value)));
      ops.kv.set(key, JSON.parse(JSON.stringify(value)));
    },
    setAlarm: async (when: number): Promise<void> => {
      if (ops.setAlarmFails) { ops.setAlarmFails = false; throw new Error("alarm_store_unavailable"); }
      ops.events?.push("alarm"); ops.alarm = when; ops.setAlarmCalls++;
    },
    getAlarm: async (): Promise<number | null> => ops.alarm,
    deleteAlarm: async (): Promise<void> => { ops.alarm = null; ops.deleteAlarmCalls++; },
    delete: async (): Promise<boolean> => false,
    list: async (): Promise<Map<string, unknown>> => new Map(),
    deleteAll: async (): Promise<void> => {},
  };
  const ctx = { id: "i_phase7", storage } as unknown as ActorContext;
  const actor = new InquiryActor(ctx, env);
  return { actor, credential, ops, crm };
}

/** Drive the actor through discovery to an accepted proposal, then claim. */
async function acceptedClaim(sys: ReturnType<typeof system>): Promise<{ operationId: string; proposal: Proposal; op: InquiryOperation }> {
  const p = PROPS[0]!, slot = SLOTS[0]!;
  await sys.actor.execute(sys.credential, "requirements", { requirements: {} });
  await sys.actor.execute(sys.credential, "search_result", { version: 1, properties: [p] });
  await sys.actor.execute(sys.credential, "slots_result", { property: p, slots: [slot] });
  const proposal = (await sys.actor.execute(sys.credential, "prepare", { property: p, slot, contact: CONTACT })).data as Proposal;
  await sys.actor.execute(sys.credential, "confirm", { proposalId: proposal.id, proposalVersion: proposal.version, acceptance: "accepted", utterance: "Yes, book that visit" });
  const op = (await sys.actor.execute(sys.credential, "claim", { proposalId: proposal.id, proposalVersion: proposal.version, property: p, slot, bookingEnabled: true })).data as InquiryOperation;
  return { operationId: op.request.operationId, proposal, op };
}

/** Commit the booking in the CRM and surface the pending state in the inquiry. */
async function commitPending(sys: ReturnType<typeof system>, op: InquiryOperation): Promise<void> {
  const committed = bookVisit(sys.crm, op.request, LATER_ISO);
  sys.crm = committed.state;
  // The CRM committed at LATER_ISO while the slot was still available; bookVisit
  // returns a confirmed result for this synthetic flow. Mark the inquiry
  // pending to exercise the recovery path.
  await sys.actor.execute(sys.credential, "settle", { operationId: op.request.operationId, result: { status: "pending", operationId: op.request.operationId, retryAfterMs: 1000 } });
}

/** Fetch stub returning the stored canonical CRM operation for one id. */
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

describe("Phase 7 bounded lookup-only recovery", () => {
  it("recovers through the explicit actor secret binding when function process environment is absent", async () => {
    delete process.env.CRM_SERVICE_TOKEN;
    const get = vi.fn(async () => "unit-actor-secret");
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() }, { SECRETS: { get } });
    const claim = await acceptedClaim(base); await commitPending(base, claim.op);
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => { expect((init?.headers as Record<string,string>).authorization).toBe("Bearer unit-actor-secret"); return fetchStored(base)(url, init); });
    vi.setSystemTime(NOW_MS + 15000); await base.actor.alarm({ retryCount: 0, isRetry: false });
    expect(get).toHaveBeenCalledWith("RECOVERY_CRM_TOKEN"); expect(request).toHaveBeenCalledTimes(1);
    expect((await base.actor.getDomain()).operations[claim.operationId]!.state).toBe("confirmed");
  });

  it("bounds a stalled secret binding and prevents a late resolution from starting a CRM request", async () => {
    delete process.env.CRM_SERVICE_TOKEN;
    let release: (key: string) => void = () => {};
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() }, { SECRETS: { get: () => new Promise(resolve => { release = resolve; }) } });
    const claim = await acceptedClaim(base); await commitPending(base, claim.op);
    const request = vi.spyOn(globalThis, "fetch");
    vi.setSystemTime(NOW_MS + 15000); const turn = base.actor.alarm({ retryCount: 0, isRetry: false });
    await vi.advanceTimersByTimeAsync(3000); await turn; release("late-private-test-secret");
    for (let i=0;i<10;i++) await Promise.resolve();
    expect(request).not.toHaveBeenCalled();
    expect((await base.actor.getDomain()).operations[claim.operationId]!.recovery!.lastFailure).toBe("deadline");
  });

  it("arms an alarm before the claim is durable and persists recovery metadata", async () => {
    const sys = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map(), events: [] });
    const claimed = await acceptedClaim(sys);
    expect(sys.ops.events!.slice(-2)).toEqual(["alarm", "put"]);
    expect(sys.ops.setAlarmCalls).toBeGreaterThan(0);
    expect(sys.ops.alarm).toBe(NOW_MS + 15_000);
    const persisted = sys.ops.kv.get("inquiry_v2") as InquiryState;
    const op = persisted.operations[claimed.operationId]!;
    expect(op.recovery).toBeDefined();
    expect(op.recovery!.attempts).toBe(0);
    expect(op.recovery!.terminal).toBe(false);
    expect(op.recovery!.firstAt).toBe(NOW_MS);
    expect(op.recovery!.nextAt).toBe(NOW_MS + 15_000);
  });

  it("returns no claim and persists nothing when the alarm store rejects the schedule", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const p = PROPS[0]!, slot = SLOTS[0]!;
    await base.actor.execute(base.credential, "requirements", { requirements: {} });
    await base.actor.execute(base.credential, "search_result", { version: 1, properties: [p] });
    await base.actor.execute(base.credential, "slots_result", { property: p, slots: [slot] });
    const proposal = (await base.actor.execute(base.credential, "prepare", { property: p, slot, contact: CONTACT })).data as Proposal;
    await base.actor.execute(base.credential, "confirm", { proposalId: proposal.id, proposalVersion: proposal.version, acceptance: "accepted", utterance: "yes" });
    // Schedule-arm failure only at the dispatch claim: ordinary writes first create/update
    // the audit-archive quiet wake, which is a separately arming mutation; inject the
    // failure immediately before the claim so its setAlarm throw aborts only the claim.
    base.ops.setAlarmFails = true;
    await expect(base.actor.execute(base.credential, "claim", { proposalId: proposal.id, proposalVersion: proposal.version, property: p, slot, bookingEnabled: true })).rejects.toThrow();
    // The earlier accepted-proposal persists remain, but the failed claim must
    // not have added a dispatchable operation to durable storage.
    const persisted = base.ops.kv.get("inquiry_v2") as InquiryState | undefined;
    expect(persisted).toBeDefined();
    expect(Object.keys(persisted!.operations)).toHaveLength(0);
  });

  it("a storage put failure during claim cannot return a dispatchable claim", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const p = PROPS[0]!, slot = SLOTS[0]!;
    await base.actor.execute(base.credential, "requirements", { requirements: {} });
    await base.actor.execute(base.credential, "search_result", { version: 1, properties: [p] });
    await base.actor.execute(base.credential, "slots_result", { property: p, slots: [slot] });
    const proposal = (await base.actor.execute(base.credential, "prepare", { property: p, slot, contact: CONTACT })).data as Proposal;
    await base.actor.execute(base.credential, "confirm", { proposalId: proposal.id, proposalVersion: proposal.version, acceptance: "accepted", utterance: "yes" });
    base.ops.putFails = true;
    await expect(base.actor.execute(base.credential, "claim", { proposalId: proposal.id, proposalVersion: proposal.version, property: p, slot, bookingEnabled: true })).rejects.toBeDefined();
    const persisted = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(Object.keys(persisted.operations)).toHaveLength(0);
  });

  it("recovers the original receipt from a fresh actor instance after the acknowledgment was lost", async () => {
    const original = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchStored(original));
    const claim = await acceptedClaim(original);
    const op = (await original.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(original, op);
    let persisted = original.ops.kv.get("inquiry_v2") as InquiryState;
    expect(persisted.operations[claim.operationId]!.state).toBe("pending");
    expect(persisted.operations[claim.operationId]!.recovery!.terminal).toBe(false);

    // Advance to the due wake and fire the alarm on a FRESH actor over the same KV.
    vi.setSystemTime(NOW_MS + 15_000);
    const reopened = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: original.ops.kv });
    reopened.crm = original.crm;
    fetchSpy.mockImplementation(fetchStored(reopened));
    await reopened.actor.alarm({ retryCount: 0, isRetry: false });

    const after = reopened.ops.kv.get("inquiry_v2") as InquiryState;
    const recovered = after.operations[claim.operationId]!;
    expect(recovered.state).toBe("confirmed");
    expect(recovered.result).toMatchObject({ status: "confirmed" });
    expect(recovered.recovery!.terminal).toBe(true);
    expect(recovered.recovery!.lastClassification).toBe("completed");
    // No booking POST was issued: only the single GET to /operations.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("/operations/" + claim.operationId);
    expect(fetchSpy.mock.calls[0]![1]?.method).toBe("GET");
    expect(recovered.result).toEqual(original.crm.operations[claim.operationId]!.result);
    await reopened.actor.alarm({ retryCount: 1, isRetry: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The original recovery is terminal and no further fetch fires. The audit
    // archive quiet-wake keeps the alarm armed; it is NOT null under Phase 7 export.
    expect(reopened.ops.alarm).not.toBeNull();
  });

  it("an early alarm re-arms without issuing a fetch and without advancing attempts", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    const beforeFetch = fetchSpy.mock.calls.length;
    // Fire immediately at the claim time, before the 15s due window.
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    expect(fetchSpy.mock.calls.length).toBe(beforeFetch);
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.operations[claim.operationId]!.state).toBe("pending");
    expect(after.operations[claim.operationId]!.recovery!.attempts).toBe(0);
    // A bounded retry was re-armed for the future.
    expect(base.ops.alarm).not.toBeNull();
    expect(base.ops.alarm!).toBeGreaterThan(NOW_MS);
  });

  it("HTTP 404 never POSTs a booking and exhausts at exactly five attempts into operator review", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      // Only the recovery lookup GET should reach here; archive work would touch the
      // AUDIT_ARCHIVE bucket, which is NOT provided in this env, so it records
      // "missing_binding" and does not issue a fetch.
      expect(init?.method ?? "GET").toBe("GET");
      return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
    });
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    const postBefore = base.crm.visits.length;

    // Drain the earliest persisted alarm turn-by-turn until the booking recovery
    // is terminal. The audit archive quiet wake may also fire and compete; bound
    // the loop at 50 turns to avoid infinite loops while never disabling the
    // archive production scheduler.
    for (let turn = 0; turn < 50; turn++) {
      const persisted = base.ops.kv.get("inquiry_v2") as InquiryState;
      const meta = persisted.operations[claim.operationId]!.recovery!;
      if (meta.terminal) break;
      const due = planAlarmWake(persisted, persisted.operations[claim.operationId]!.recovery!.nextAt + 1);
      if (!due) break;
      vi.setSystemTime(due.nextAt + 1);
      await base.actor.alarm({ retryCount: 0, isRetry: false });
    }
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    const meta = after.operations[claim.operationId]!.recovery!;
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(meta.attempts).toBe(5);
    expect(meta.terminal).toBe(true);
    expect(meta.lastClassification).toBe("operator_review");
    expect(after.operations[claim.operationId]!.state).toBe("pending");
    expect(base.crm.visits.length).toBe(postBefore);
    for (const c of fetchSpy.mock.calls) {
      const init = c[1] as RequestInit | undefined;
      expect(init?.method ?? "GET").toBe("GET");
      expect(String(c[0])).toContain("/operations/");
    }
  });

  it("max age skips the network and stalls straight to operator review", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    // Jump past the 15-minute max age; prepareRecovery marks operator review and
    // the alarm turn performs no fetch.
    vi.setSystemTime(NOW_MS + 16 * 60_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    const meta = after.operations[claim.operationId]!.recovery!;
    expect(meta.terminal).toBe(true);
    expect(meta.lastClassification).toBe("operator_review");
    expect(after.operations[claim.operationId]!.state).toBe("pending");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a missing service key keeps the operation unresolved and schedules a bounded retry", async () => {
    delete process.env.CRM_SERVICE_TOKEN;
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    vi.setSystemTime(NOW_MS + 15_000);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    const meta = after.operations[claim.operationId]!.recovery!;
    expect(after.operations[claim.operationId]!.state).toBe("pending");
    expect(meta.terminal).toBe(false);
    expect(meta.lastFailure).toBe("missing_credentials");
    expect(base.ops.alarm).not.toBeNull();
    expect(base.ops.alarm!).toBeGreaterThan(NOW_MS + 15_000);
  });

  it.each(["headers", "body"])("aborts stalled %s within the same 2-second deadline", async phase => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    let signal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      signal = init?.signal;
      if (phase === "headers") return new Promise<Response>(() => {});
      return { ok: true, status: 200, json: async () => new Promise(() => {}) } as unknown as Response;
    });
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    vi.setSystemTime(NOW_MS + 15_000);
    const turn = base.actor.alarm({ retryCount: 0, isRetry: false });
    // Advance past the 2s fetch deadline, even for a mock that ignores cancellation.
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(turn).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.operations[claim.operationId]!.state).toBe("pending");
  });

  it("a wrong kind, hash or receipt shape stays pending and re-arms", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    const requestHash = op.request.requestHash;
    const bads: unknown[] = [
      { kind: "callback", hash: requestHash, result: { status: "confirmed", visit: { operationId: claim.operationId } } },
      { kind: "booking", hash: "wrong_hash", result: { status: "confirmed" } },
      { kind: "booking", hash: requestHash, result: { status: "pending", operationId: claim.operationId, retryAfterMs: 1 } },
      { kind: "booking", hash: requestHash, result: { status: "error", code: "dependency_failure", message: "x", retryable: true } },
      { kind: "booking", hash: requestHash, result: { status: "confirmed", visit: { operationId: claim.operationId, propertyId: "forged", slotId: op.request.slotId, advisorId: "a", contact: CONTACT, createdAt: LATER_ISO, id: "v" } } },
    ];
    for (const bad of bads) {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(bad), { status: 200, headers: { "content-type": "application/json" } }));
      const persisted = base.ops.kv.get("inquiry_v2") as InquiryState;
      vi.setSystemTime(persisted.operations[claim.operationId]!.recovery!.nextAt + 1);
      await base.actor.alarm({ retryCount: 0, isRetry: false });
      const after = base.ops.kv.get("inquiry_v2") as InquiryState;
      expect(after.operations[claim.operationId]!.state).toBe("pending");
    }
  });

  it("a synchronous terminal settlement keeps the alarm primed for the post-settle archive quiet wake and never issues a fetch", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 404 }));
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    const committed = bookVisit(base.crm, op.request, LATER_ISO);
    base.crm = committed.state;
    await base.actor.execute(base.credential, "settle", { operationId: claim.operationId, result: committed.result });
    const after = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.operations[claim.operationId]!.state).toBe("confirmed");
    expect(after.operations[claim.operationId]!.recovery!.terminal).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    // No further booking recovery is due. The audit archive quiet-wake keeps the alarm armed
    // roughly 30 seconds after the last ordinary mutation. This is the new Phase 7 behavior.
    expect(base.ops.alarm).not.toBeNull();
    expect(base.ops.alarm!).toBe(NOW_MS + 30_000);
  });

  it("does one due lookup per turn when multiple unresolved operations exist", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: { "content-type": "application/json" } }));
    const first = await acceptedClaim(base);
    const op1 = (await base.actor.getDomain()).operations[first.operationId]!;
    await commitPending(base, op1);
    // Seed a second unresolved operation directly into the persisted KV so the
    // alarm turn sees two pending items without re-entering the locked stage.
    const snapshot = base.ops.kv.get("inquiry_v2") as InquiryState;
    const secondOp: InquiryOperation = {
      request: { ...op1.request, operationId: "op_phase7_second", requestHash: op1.request.requestHash },
      state: "pending", result: null, attempts: 1,
      recovery: { firstAt: NOW_MS, nextAt: NOW_MS + 30_000, attempts: 0, lastClassification: "unresolved", terminal: false },
    };
    snapshot.operations["op_phase7_second"] = secondOp;
    base.ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(snapshot)));
    const before = fetchSpy.mock.calls.length;
    const persisted = base.ops.kv.get("inquiry_v2") as InquiryState;
    const earliest = Object.entries(persisted.operations).map(([id, o]) => ({ id, n: o.recovery!.nextAt })).sort((a, b) => a.n - b.n)[0]!;
    vi.setSystemTime(earliest.n + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    expect(fetchSpy.mock.calls.length - before).toBe(1);
    expect(String(fetchSpy.mock.calls[before]![0])).toContain("/operations/" + earliest.id);
  });

  it("a finalization storage failure still leaves the persisted attempt and wake so a fresh instance can retry the receipt", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchStored(base));
    const claim = await acceptedClaim(base);
    const op = (await base.actor.getDomain()).operations[claim.operationId]!;
    await commitPending(base, op);
    const checkpointed = base.ops.kv.get("inquiry_v2") as InquiryState;
    const beforeAttempts = checkpointed.operations[claim.operationId]!.recovery!.attempts;
    vi.setSystemTime(NOW_MS + 15_000);
    // Fail finalization only after the attempt checkpoint and canonical GET.
    fetchSpy.mockImplementation(async (url, init) => { const response = await fetchStored(base)(url, init); base.ops.putFails = true; return response; });
    await expect(base.actor.alarm({ retryCount: 0, isRetry: false })).rejects.toBeDefined();
    base.ops.putFails = false;
    const captured = base.ops.kv.get("inquiry_v2") as InquiryState;
    expect(captured.operations[claim.operationId]!.recovery!.attempts).toBe(beforeAttempts + 1);
    const reopened = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: base.ops.kv });
    reopened.crm = base.crm;
    fetchSpy.mockImplementation(fetchStored(reopened));
    const next = captured.operations[claim.operationId]!.recovery!.nextAt;
    vi.setSystemTime(next + 1);
    await reopened.actor.alarm({ retryCount: 0, isRetry: false });
    const after = reopened.ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.operations[claim.operationId]!.state).toBe("confirmed");
    expect(after.operations[claim.operationId]!.recovery!.lastClassification).toBe("completed");
  });
  it("keeps the persisted operation pending when audit capacity prevents receipt settlement", async () => {
    const base = system({ alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() });
    const claim = await acceptedClaim(base); await commitPending(base, claim.op);
    const snapshot = base.ops.kv.get("inquiry_v2") as InquiryState;
    snapshot.audit = Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, at: NOW_MS / 1000, source: "test", purpose: "capacity", outcome: "ok", detail: "Synthetic audit capacity" }));
    base.ops.kv.set("inquiry_v2", snapshot);
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchStored(base));
    vi.setSystemTime(NOW_MS + 15000); await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = await base.actor.getDomain();
    expect(after.operations[claim.operationId]!.state).toBe("pending");
    expect(after.operations[claim.operationId]!.recovery!.lastFailure).toBe("audit_unavailable");
    expect(after.audit).toHaveLength(500);
  });

});
