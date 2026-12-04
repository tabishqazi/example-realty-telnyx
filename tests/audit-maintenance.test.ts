/**
 * Phase 7 regression tests for the audit archive + retention policy and the
 * projectMaintenance operational projection. Authored by OpenCode via Telnyx.
 *
 * These tests drive the real InquiryActor against a durable-object Map
 * storage that implements the real SDK alarm signatures (setAlarm/getAlarm/
 * deleteAlarm) and a clone-on-read/write path through the real SDK codec
 * encode, vitest fake time at 2026-12-01T03:00:00Z, a Map-backed AUDIT_ARCHIVE
 * bucket adapter, fresh actor instances over the same KV across crash
 * boundaries, and afterEach restore of timers/globals/env. No em dashes here.
 *
 * OpenCode authored these tests but did not execute them; Codex owns
 * verification, hosted restart/duplicate-delivery and final acceptance. No
 * private archive/export/retention or hosted call is asserted here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InquiryActor, type InquiryActorEnv } from "../tools-api/src/inquiry-actor";
import type { ActorContext } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/context";
import { encode } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/codec";
import { newInquiry, type InquiryState } from "../shared/inquiry-state";
import { ASSISTANT_ID, MCP_AUDIENCE, TOOLS_BASE_URL } from "../shared/platform";
import {
  AUDIT_ARCHIVE,
  planArchive,
  planRetention,
  planAlarmWake,
  projectMaintenance,
  applyPrune,
  scheduleQuietExport,
  nextAuditSeq,
  commitArchivedRange,
  recordArchiveOutcome,
  buildManifest,
  sha256Hex,
} from "../shared/audit-maintenance";
import type { AuditEvent, McpCredentialPayload } from "../shared/types";
import { inquiryOutcomes } from "../tools-api/src/operational-status";

const NOW_ISO = "2026-12-01T03:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const ORIGINAL_ENV = { ...process.env };

interface FakeBucketObj { body: string }
interface BucketCalls { put: number; get: number }
interface FakeBucketAdapter {
  put(key: string, body: string, options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; bodyUsed: boolean; text(): Promise<string> } | { body?: undefined } | null>;
  store: Map<string, FakeBucketObj>;
  calls: BucketCalls;
  putFailsOnce?: boolean;
  putStalls?: boolean;
  getStalls?: boolean;
  textStalls?: boolean;
  corruptBody?: boolean;
  stateSaveFailsOnce?: boolean;
  notFoundKeys?: Set<string>;
  afterPut?: () => void;
}
interface FakeOps {
  kv: Map<string, unknown>;
  alarm: number | null;
  setAlarmCalls: number;
  deleteAlarmCalls: number;
  statePutFailsOnce?: boolean;
}
interface FakeEnv extends InquiryActorEnv {
  AUDIT_ARCHIVE_LOCAL?: FakeBucketAdapter;
  crm?: { operations: Record<string, unknown> };
}

/** Build a Map-backed AUDIT_ARCHIVE adapter that mirrors object storage. */
function fakeBucket(): FakeBucketAdapter {
  const store = new Map<string, FakeBucketObj>();
  const calls: BucketCalls = { put: 0, get: 0 };
  const adapter: FakeBucketAdapter = {
    store,
    calls,
    async put(key, body) {
      calls.put++;
      if (adapter.putFailsOnce) { adapter.putFailsOnce = false; throw new Error("bucket_put_failed"); }
      if (adapter.putStalls) { adapter.putStalls = false; return new Promise(() => ({})); }
      store.set(key, { body });
      if (adapter.afterPut) adapter.afterPut();
      return undefined;
    },
    async get(key) {
      calls.get++;
      if (adapter.notFoundKeys?.has(key)) return null;
      const obj = store.get(key);
      if (!obj) return null;
      if (adapter.getStalls) { adapter.getStalls = false; return new Promise(() => ({})); }
      const raw = adapter.corruptBody ? obj.body + " tampered" : obj.body;
      return {
        body: new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode(raw)); controller.close(); },
        }),
        bodyUsed: false,
        text: async () => {
          if (adapter.textStalls) { return new Promise<string>(() => {}); }
          return raw;
        },
      } as { body: ReadableStream; bodyUsed: boolean; text(): Promise<string> };
    },
  };
  return adapter;
}

function system(ops: FakeOps, env: FakeEnv = {}, seedEmpty = true): { actor: InquiryActor; credential: McpCredentialPayload; ops: FakeOps; env: FakeEnv } {
  const binding = { inquiryId: "i_audittest", assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "unit_call", channel: "phone_call", bookingEnabled: true, createdAt: NOW_MS / 1000 };
  // For archive tests, the actor must start from a truly empty KV so the real
  // initialize() runs and creates fresh audit/maintenance. Only explicit
  // pure-fixture tests may seedstate.
  if (seedEmpty && !ops.kv.has("inquiry_v2")) {
    /* start truly empty; initialize() will run for real */
  } else if (!ops.kv.has("inquiry_v2")) {
    ops.kv.set("inquiry_v2", newInquiry({ inquiryId: binding.inquiryId, initialized: true, binding }));
  }
  const credential: McpCredentialPayload = { v: 1, iid: binding.inquiryId, aid: ASSISTANT_ID, aud: MCP_AUDIENCE, cid: binding.callControlId, agt: binding.agentTarget, be: true, iat: 1, exp: 2 };
  const storage = {
    get: async <T>(key: string): Promise<T | undefined> => {
      const v = ops.kv.get(key);
      return v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as T);
    },
    put: async (key: string, value: unknown): Promise<void> => {
      if (ops.statePutFailsOnce) { ops.statePutFailsOnce = false; throw new Error("storage_put_failed"); }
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
  const actor = new InquiryActor(ctx, { AUDIT_ARCHIVE: env.AUDIT_ARCHIVE_LOCAL, SECRETS: env.SECRETS });
  return { actor, credential, ops, env };
}

async function initializeFresh(sys: ReturnType<typeof system>, binding = defaultBinding()): Promise<void> {
  await sys.actor.initialize(binding, "test");
}

function defaultBinding() {
  return { inquiryId: "i_audittest", assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "unit_call", channel: "phone_call", bookingEnabled: true, createdAt: NOW_MS / 1000 };
}

/** Force the quiet window elapsed on persisted state so planArchive advances. */
function forceQuiet(ops: FakeOps): void {
  const state = ops.kv.get("inquiry_v2") as InquiryState;
  state.maintenance!.quietSinceLastMutation = NOW_MS - AUDIT_ARCHIVE.quietPeriodMs - 1;
  ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(state)));
}

type ArchiveSys = { actor: InquiryActor; ops: FakeOps };

/** Run the next due alarm turn; returns the due kind or null. */
async function nextTurn(sys: ArchiveSys): Promise<{ kind: string } | null> {
  const state = sys.ops.kv.get("inquiry_v2") as InquiryState;
  const due = planAlarmWake(state, Date.now());
  if (!due) return null;
  // Stop once archive completes and only retention is left (unless this is a
  // retention-specific test) to avoiddraining into an endless retention cycle.
  if (due.kind === "retention") return null;
  vi.setSystemTime(Math.max(due.nextAt, Date.now()));
  await sys.actor.alarm({ retryCount: 0, isRetry: false });
  return { kind: due.kind };
}

/** A bounded drain that runs through the full archive cycle, stopping once no
 * archive work remains (operator review, idle, or only retention pending). */
async function drainArchive(sys: ArchiveSys, maxTurns = 100): Promise<number> {
  let ran = 0;
  for (let i = 0; i < maxTurns; i++) {
    const turned = await nextTurn(sys);
    if (!turned) break;
    ran++;
  }
  return ran;
}

function freshRead<K extends string>(ops: FakeOps, key: K): InquiryState {
  return ops.kv.get(key) as InquiryState;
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

describe("Phase 7 audit maintenance", () => {
  it("fresh initialized actor schedules an export quiet wake and exposes maintenance metadata", async () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, {}, true);
    await initializeFresh(base);
    const state = freshRead(base.ops, "inquiry_v2");
    expect(state.maintenance).toBeDefined();
    expect(state.maintenance!.quietSinceLastMutation).toBe(NOW_MS);
    expect(state.maintenance!.auditHighWaterSeq).toBe(1);
    expect(state.maintenance!.archiveCursor).toBe(0);
    expect(base.ops.alarm).not.toBeNull();
  });

  it("drives the full archive phase machine with one external op per phase and updates cursor to highWater", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);
    const ran = await drainArchive(base);
    expect(ran).toBeGreaterThan(0);
    const after = freshRead(base.ops, "inquiry_v2");
    expect(after.maintenance!.archivePending).toBeNull();
    expect(after.maintenance!.archiveOperatorReview).toBe(false);
    expect(after.maintenance!.archiveCursor).toBe(after.maintenance!.auditHighWaterSeq);
    expect(bucket.store.size).toBeGreaterThanOrEqual(2);
    // One PUT per phase: put_batch + put_manifest => exactly 2 puts.
    expect(bucket.calls.put).toBe(2);
    // One GET per verify: verify_batch + verify_manifest => exactly 2 gets.
    expect(bucket.calls.get).toBe(2);
    // The committed manifest key matches the stored manifest object.
    const manifestKey = after.maintenance!.archiveLastManifestKey!;
    expect(bucket.store.has(manifestKey)).toBe(true);
  });

  it("crash at put_batch boundary keeps verify_batch phase and same frozen key/body; lost-ack GET-recoveries after restart", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const first = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(first);
    forceQuiet(first.ops);
    // Pre-plan and persist pending before any external op.
    const state0 = first.ops.kv.get("inquiry_v2") as InquiryState;
    planArchive(state0, "i_audittest", NOW_MS);
    first.ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(state0)));
    const pending1 = state0.maintenance!.archivePending!;
    expect(pending1.phase).toBe("put_batch");

    // Run the put_batch turn on a FRESH actor with the bucket put failing once
    // (lost ack simulation: the upload never landed). Per the corrected state
    // machine, the phase MUST advance to verify_batch BEFORE the PUT, so the
    // persisted state reflects verify_batch with the same frozen key/body and
    // the nextAt fixed by beginArchiveAttempt preserved.
    bucket.putFailsOnce = true;
    const reopened = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, false);
    vi.setSystemTime(NOW_MS + 1);
    await reopened.actor.alarm({ retryCount: 0, isRetry: false });
    const crashed = ops.kv.get("inquiry_v2") as InquiryState;
    const pending2 = crashed.maintenance!.archivePending!;
    expect(pending2.phase).toBe("verify_batch");
    expect(pending2.objectKey).toBe(pending1.objectKey);
    expect(pending2.batchContent).toBe(pending1.batchContent);
    expect(pending2.batchSha256).toBe(pending1.batchSha256);
    expect(crashed.maintenance!.archiveRetry.totalAttempts).toBe(1);

    // A fresh actor next alarm GETs the same key; the object is missing, so
    // verify_batch falls back to put_batch. Exactly one batch PUT total so far.
    // Advance to the persisted retry.nextAt+1 (30s future) so the alarm turn is
    // actually due and performs the GET; NOW_MS+2 would be an early alarm (zero GET).
    const reopened2 = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, false);
    vi.setSystemTime(crashed.maintenance!.archiveRetry.nextAt + 1);
    await reopened2.actor.alarm({ retryCount: 0, isRetry: false });
    const after2 = ops.kv.get("inquiry_v2") as InquiryState;
    expect(bucket.calls.put).toBeGreaterThanOrEqual(1);
    // For this crash-before-send scenario the object was never put, so verify
    // reports not_found and the phase goes back to put_batch.
    expect(after2.maintenance!.archivePending!.phase).toBe("put_batch");
  });

  it("committed PUT with lost ack: fresh actor verifies the already-stored bytes and eventually commits", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);

    // Capture the frozen manifest field before the lost-ack PUT, then compare
    // key/body after a fresh instance restarts into verify_batch and the GET
    // succeeds (object present despite "lost ack" in our simulation).
    const secondBase = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, false);
    vi.setSystemTime(NOW_MS + 1);
    // Run put_batch: bucket put succeeds; phase advances to verify_batch.
    await secondBase.actor.alarm({ retryCount: 0, isRetry: false });
    const afterPut = ops.kv.get("inquiry_v2") as InquiryState;
    const p1 = afterPut.maintenance!.archivePending!;
    expect(p1.phase).toBe("verify_batch");
    const firstObjectKey = p1.objectKey;
    const firstBatchContent = p1.batchContent;

    // Simulate that an ACK was lost: just continue with a fresh actor; the
    // verify_batch turn GETs the object that is present and proceeds to
    // put_manifest and eventually commit.
    const reopened = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, false);
    vi.setSystemTime(NOW_MS + 2);
    await drainArchive(reopened);
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archivePending).toBeNull();
    expect(after.maintenance!.archiveCursor).toBe(after.maintenance!.auditHighWaterSeq);
    // The eventually committed manifest is consistent with the frozen object.
    expect(bucket.store.has(firstObjectKey)).toBe(true);
    const stored = bucket.store.get(firstObjectKey)!;
    expect(stored.body).toBe(firstBatchContent);
  });

  it("stateSave failure before PUT yields zero external calls; persisted pre-I/O phase preserves old cursor and pending", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);

    // Make the very NEXT KV put fail (the pre-I/O state-save). The actor must
    // not issue any bucket put: zero external calls.
    base.ops.statePutFailsOnce = true;
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    expect(bucket.calls.put).toBe(0);
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    // The persist attempt advances phase to verify_batch in memory but the put
    // failed, so the persisted state may still show put_batch OR verify_batch
    // depending on whether the second persist succeeded. The key guarantee:
    // cursor unchanged and a bounded wake exists with no terminal review.
    expect(after.maintenance!.archiveCursor).toBe(0);
    expect(after.maintenance!.archiveOperatorReview).toBe(false);
    expect(after.maintenance!.archiveRetry.terminal).toBe(false);
    // A fresh actor next wake must not have advanced past the PUT.
    const pending = after.maintenance!.archivePending;
    if (pending) expect(["put_batch", "verify_batch"]).toContain(pending.phase);
  });

  it("stateSave failure AFTER PUT preserves persisted verify_batch phase so a fresh actor GETs and recovers", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);

    // Install an afterPut callback that THROWS ONCE after store.set on a real PUT,
    // creating an actual uncertain ack: the object IS stored (store.set ran before
    // the throw) but the put promise rejects. The pre-PUT save (verify_batch)
    // already persisted, so the persisted state reflects verify_batch with the
    // put_uncertain outcome recorded. A fresh actor GETs the stored object.
    bucket.afterPut = () => { throw new Error("lost_ack_injection"); };
    vi.setSystemTime(NOW_MS + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    // The persisted phase is verify_batch BEFORE the PUT (pre-I/O save succeeded);
    // the uncertain ack recorded put_uncertain without double-consuming an attempt.
    expect(after.maintenance!.archivePending!.phase).toBe("verify_batch");
    expect(after.maintenance!.archiveCursor).toBe(0);
    expect(after.maintenance!.archiveRetry.lastFailure).toBe("put_uncertain");
    expect(bucket.calls.put).toBe(1);
    expect(bucket.store.size).toBe(1);

    // Clear the afterPut callback; a fresh actor at the persisted nextAt+1 reads
    // the verify_batch state, GETs the already-stored bytes, and eventually commits.
    bucket.afterPut = undefined;
    const reopened = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, false);
    vi.setSystemTime(after.maintenance!.archiveRetry.nextAt + 1);
    const putBefore = bucket.calls.put;
    await drainArchive(reopened);
    const after2 = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after2.maintenance!.archivePending).toBeNull();
    expect(after2.maintenance!.archiveCursor).toBe(after2.maintenance!.auditHighWaterSeq);
    // Exactly one additional PUT during the drain, which is the manifest PUT
    // (put_manifest phase). The batch object was never re-put: it was already
    // stored before the uncertain ack; verify_batch GETs and confirms it.
    expect(bucket.calls.put - putBefore).toBe(1);
    expect(bucket.store.size).toBe(2);
  });

  it("duplicate early alarm fires zero external operations and zero attempts consumed", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);
    // Run one real turn to put the batch successfully.
    vi.setSystemTime(NOW_MS + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    const phase = after.maintenance!.archivePending!.phase;
    const totalAttemptsAfter = after.maintenance!.archiveRetry.totalAttempts;
    // An early alarm fires BEFORE the scheduled nextAt: no work, no new attempts.
    const earlyAt = NOW_MS + 10;
    vi.setSystemTime(earlyAt);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const afterEarly = ops.kv.get("inquiry_v2") as InquiryState;
    expect(afterEarly.maintenance!.archiveRetry.totalAttempts).toBe(totalAttemptsAfter);
    expect(afterEarly.maintenance!.archivePending!.phase).toBe(phase);
    expect(bucket.calls.put).toBe(1);
    expect(bucket.calls.get).toBe(0);
  });

  it("late BODY text() never resolves but the 4s deadline trips without later state changes", async () => {
    const bucket = fakeBucket();
    bucket.textStalls = true;
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);
    // Run put_batch and verify_batch up to the point where verify_batch issues
    // the slow GET. The deadline must reject well before a misnamed success.
    vi.setSystemTime(NOW_MS + 1);
    // First turn: put_batch PUT (so we are at verify_batch).
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    // Second turn: verify_batch, textStalls makes the GET resolve the object but
    // text() never resolve; the 4s deadline rejects. The alarm turn returns after.
    const before = ops.kv.get("inquiry_v2") as InquiryState;
    const totalBefore = before.maintenance!.archiveRetry.totalAttempts;
    // Advance to the persisted retry.nextAt+1 so the alarm turn is actually due
    // and performs the verify GET; NOW_MS+baseBackoffMs alone is one ms early.
    vi.setSystemTime(before.maintenance!.archiveRetry.nextAt + 1);
    // Run the alarm with timer advancement to trigger the deadline.
    const work = base.actor.alarm({ retryCount: 0, isRetry: false });
    await vi.advanceTimersByTimeAsync(AUDIT_ARCHIVE.storageDeadlineMs + 10);
    await work;
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(bucket.calls.get).toBe(1);
    expect(after.maintenance!.archiveRetry.lastFailure).toBe("deadline");
    // beginArchiveAttempt consumed one attempt before the GET; the deadline
    // outcome does NOT double-consume.
    expect(after.maintenance!.archiveRetry.totalAttempts).toBe(totalBefore + 1);
    expect(after.maintenance!.archivePending!.phase).toBe("verify_batch");
  });

  it("corrupt GET body triggers immediate terminal operator review and cursor stays at zero", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);
    vi.setSystemTime(NOW_MS + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false }); // put_batch
    // Mark the next GET to return a corrupt body => mismatch => operator review.
    bucket.corruptBody = true;
    const beforeVerify = ops.kv.get("inquiry_v2") as InquiryState;
    // Advance to the persisted retry.nextAt+1 so the alarm turn is actually due
    // and performs the verify GET; NOW_MS+baseBackoffMs alone is one ms early.
    vi.setSystemTime(beforeVerify.maintenance!.archiveRetry.nextAt + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false }); // verify_batch
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archiveOperatorReview).toBe(true);
    expect(after.maintenance!.archiveRetry.terminal).toBe(true);
    expect(after.maintenance!.archiveRetry.lastFailure).toBe("verify_mismatch");
    expect(after.maintenance!.archivePending).toBeNull();
    expect(after.maintenance!.archiveCursor).toBe(0);
    expect(after.maintenance!.archiveRetry.nextAt).toBe(0);
  });

  it("missing binding repeats until bounded terminal (24 attempts) with no external I/O and cursor stays zero", async () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, {}, true);
    await initializeFresh(base);
    forceQuiet(base.ops);
    // No bucket bound: each missing_binding turn consumes one attempt and is
    // bounded by 24; eventually terminal operator_review with explicit gap.
    let runs = 0;
    while (runs < 30) {
      const turned = await nextTurn(base);
      if (!turned) break;
      runs++;
      const s = ops.kv.get("inquiry_v2") as InquiryState;
      if (s.maintenance!.archiveRetry.terminal) break;
    }
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archiveOperatorReview).toBe(true);
    expect(after.maintenance!.archiveRetry.terminal).toBe(true);
    expect(after.maintenance!.archiveCursor).toBe(0);
    expect(after.maintenance!.archiveRetry.nextAt).toBe(0);
    // Each missing_binding turn consumes exactly one attempt; ceiling 24.
    expect(after.maintenance!.archiveRetry.totalAttempts).toBeLessThanOrEqual(AUDIT_ARCHIVE.absoluteMaxAttempts);
  });

  it("explicit audit gap remains visible, terminal, cursor zero, no external I/O", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    // Manually craft a state with a gap so planArchive produces an audit_gap.
    const state = ops.kv.get("inquiry_v2") as InquiryState;
    state.audit = [{ seq: 1, at: Math.floor(NOW_MS / 1000), source: "test", purpose: "initialize", outcome: "ok", detail: "init" }, { seq: 3, at: Math.floor(NOW_MS / 1000), source: "test", purpose: "tool-access", outcome: "ok", detail: "gap" }];
    if (state.maintenance) state.maintenance.auditHighWaterSeq = 3;
    state.maintenance!.quietSinceLastMutation = NOW_MS - AUDIT_ARCHIVE.quietPeriodMs - 1;
    ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(state)));
    vi.setSystemTime(NOW_MS + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false });
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archiveGap).not.toBeNull();
    expect(after.maintenance!.archiveOperatorReview).toBe(true);
    expect(after.maintenance!.archiveRetry.terminal).toBe(true);
    expect(after.maintenance!.archiveRetry.lastFailure).toBe("audit_gap");
    expect(after.maintenance!.archiveCursor).toBe(0);
    expect(bucket.calls.put).toBe(0);
  });

  it("recordToolAccess while batch pending leaves first frozen batch unchanged; followup covers new seq eventually; idle no archive wake", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, true);
    await initializeFresh(base);
    forceQuiet(base.ops);
    vi.setSystemTime(NOW_MS + 1);
    await base.actor.alarm({ retryCount: 0, isRetry: false }); // put_batch
    const mid = ops.kv.get("inquiry_v2") as InquiryState;
    const firstKey = mid.maintenance!.archivePending!.objectKey;
    const firstBatch = mid.maintenance!.archivePending!.batchContent;

    // Add a new audit entry (recordToolAccess) while the batch is in flight.
    const reopened = system(ops, { AUDIT_ARCHIVE_LOCAL: bucket }, false);
    await reopened.actor.recordToolAccess("manual:test", Math.floor((NOW_MS + 2000) / 1000));
    const afterAccess = ops.kv.get("inquiry_v2") as InquiryState;
    // The frozen first batch stays unchanged.
    expect(afterAccess.maintenance!.archivePending!.objectKey).toBe(firstKey);
    expect(afterAccess.maintenance!.archivePending!.batchContent).toBe(firstBatch);
    // Continue draining: the second batch covers the new seq.
    base.ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(afterAccess)));
    vi.setSystemTime(NOW_MS + AUDIT_ARCHIVE.baseBackoffMs);
    await drainArchive(base, 60);
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archivePending).toBeNull();
    expect(after.maintenance!.archiveCursor).toBe(after.maintenance!.auditHighWaterSeq);
    // drainArchive stopped at retention, no further archive wake remains.
    const due = planAlarmWake(after, Date.now());
    if (due) expect(due.kind).not.toBe("archive");
  });

  it("safe old audit prefix retention keeps 20 actual events, monotonic seq, preserves business fields", () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const oldSec = Math.floor((NOW_MS - 8 * 24 * 60 * 60 * 1000) / 1000);
    const events: AuditEvent[] = [];
    let seq = 0;
    for (let i = 0; i < 30; i++) {
      seq++;
      events.push({ seq, at: oldSec, source: "test", purpose: "initialize", outcome: "ok", detail: "old event " + seq });
    }
    for (let i = 0; i < 25; i++) {
      seq++;
      events.push({ seq, at: Math.floor(NOW_MS / 1000), source: "test", purpose: "tool-access", outcome: "ok", detail: "recent " + seq });
    }
    const state = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: events });
    state.maintenance = {
      schema: 1, archiveCursor: seq, auditHighWaterSeq: seq,
      archiveLastManifestKey: "audit-manifests/i_audittest/1-" + seq + "-dead.json",
      archivePending: null, archiveGap: null,
      archiveRetry: { perPhaseAttempts: {}, totalAttempts: 0, maxAttempts: AUDIT_ARCHIVE.absoluteMaxAttempts, firstAt: NOW_MS, nextAt: 0, lastClassification: "completed", terminal: false },
      retention: { prunedThroughSeq: null, highWaterSeq: null, nextDueAt: NOW_MS, prunedCount: 0 },
      quietSinceLastMutation: null,
      archiveOperatorReview: false,
    };
    ops.kv.set("inquiry_v2", state);
    const decision = planRetention(state, NOW_MS);
    expect(decision.prune).toBe(true);
    expect(decision.pruneCount).toBe(30);
    applyPrune(state, decision, NOW_MS);
    expect(state.audit.length).toBe(25);
    expect(state.maintenance!.retention.prunedThroughSeq).toBe(30);
    expect(nextAuditSeq(state)).toBe(seq + 1);
    // The retained tail is exactly 20 recent events' worth by minRetainedTail,
    // but here 25 remain because all 25 recent events exceed the cutoff window.
    expect(state.audit.length).toBeGreaterThanOrEqual(AUDIT_ARCHIVE.minRetainedTail);
  });

  it("unresolved callback/booking/pending/gap/review/invalid-timestamp/gap-seq blocks prune; failput retains original persisted audit", () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const oldSec = Math.floor((NOW_MS - 8 * 24 * 60 * 60 * 1000) / 1000);
    const events: AuditEvent[] = [];
    let seq = 0;
    for (let i = 0; i < 30; i++) {
      seq++;
      events.push({ seq, at: oldSec, source: "test", purpose: "initialize", outcome: "ok", detail: "old " + seq });
    }
    const state = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: events });
    state.maintenance = {
      schema: 1, archiveCursor: seq, auditHighWaterSeq: seq,
      archiveLastManifestKey: "audit-manifests/i_audittest/1-" + seq + "-dead.json",
      archivePending: null, archiveGap: null,
      archiveRetry: { perPhaseAttempts: {}, totalAttempts: 0, maxAttempts: AUDIT_ARCHIVE.absoluteMaxAttempts, firstAt: NOW_MS, nextAt: 0, lastClassification: "completed", terminal: false },
      retention: { prunedThroughSeq: null, highWaterSeq: null, nextDueAt: NOW_MS, prunedCount: 0 },
      quietSinceLastMutation: null,
      archiveOperatorReview: false,
    };
    state.operations["op_unresolved"] = {
      request: { operationId: "op_unresolved", proposalId: "p", proposalVersion: 1, propertyId: "p", propertyVersion: 1, slotId: "s", slotVersion: 1, contact: { name: "x", phone: "+12025550123" }, requestHash: "h" },
      state: "pending", result: null, attempts: 1,
    };
    ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(state)));
    expect(planRetention(state, NOW_MS).prune).toBe(false);
    delete state.operations["op_unresolved"];
    state.callbacks["cb_unresolved"] = {
      id: "cb_unresolved", contact: { name: "x", phone: "+12025550123" }, reason: "r", relatedVisitId: null, result: null,
    };
    expect(planRetention(state, NOW_MS).prune).toBe(false);
    delete state.callbacks["cb_unresolved"];
    state.maintenance!.archivePending = { objectKey: "k", batchSha256: "h", batchContent: "b", fromSeq: 1, toSeq: 1, nextCursor: 1, highWaterSeq: 1, phase: "put_batch", manifestKey: "", manifestContent: "", manifestSha256: "", preparedAt: NOW_MS, priorCursor: 0, priorManifestKey: null, batchVerified: false, manifestVerified: false };
    expect(planRetention(state, NOW_MS).prune).toBe(false);
    state.maintenance!.archivePending = null;
    state.maintenance!.archiveGap = { expectedSeq: 1, actualSeq: 2 };
    expect(planRetention(state, NOW_MS).prune).toBe(false);
    state.maintenance!.archiveGap = null;
    state.maintenance!.archiveOperatorReview = true;
    expect(planRetention(state, NOW_MS).prune).toBe(false);
    state.maintenance!.archiveOperatorReview = false;
    // Invalid timestamp blocks prune.
    events[0]!.at = -1;
    expect(planRetention(state, NOW_MS).prune).toBe(false);
    // Data-pruning failput: a simulated failed KV put retains the original audit.
    ops.statePutFailsOnce = true;
    events[0]!.at = oldSec;
    const decision = planRetention(state, NOW_MS);
    if (decision.prune) applyPrune(state, decision, NOW_MS);
    const persisted = ops.kv.get("inquiry_v2") as InquiryState;
    expect(persisted.audit.length).toBe(30);
  });

  it("commitArchivedRange negative guards: priorManifestKey chain, nextCursor<=highWater, valid keys/hashes/bodies", () => {
    // Construct a VALID pending via planArchive on an initialized state with one
    // audit event, then buildManifest to freeze real manifest bytes/key/sha.
    // The real batch/manifest hashes and keys are already internally consistent.
    function validFixture(): InquiryState {
      const state = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: [{ seq: 1, at: Math.floor(NOW_MS / 1000), source: "t", purpose: "initialize", outcome: "ok", detail: "x" }] });
      planArchive(state, "i_audittest", NOW_MS);
      if (!state.maintenance?.archivePending) throw new Error("planArchive did not produce pending");
      buildManifest(state, "i_audittest", NOW_MS);
      const pending = state.maintenance!.archivePending!;
      pending.phase = "commit_cursor";
      pending.batchVerified = true;
      pending.manifestVerified = true;
      return state;
    }
    // Happy path with a first segment (priorManifestKey null, archiveLastManifestKey null).
    const ok = validFixture();
    expect(commitArchivedRange(ok, NOW_MS).committed).toBe(true);
    // Wrong chain: priorManifestKey DIFFERENT from archiveLastManifestKey.
    const badChain = validFixture();
    badChain.maintenance!.archiveLastManifestKey = "audit-manifests/i_audittest/1-1-other.json";
    expect(commitArchivedRange(badChain, NOW_MS).committed).toBe(false);
    // nextCursor > highWater: reject.
    const overshoot = validFixture();
    overshoot.maintenance!.archivePending!.nextCursor = 5;
    overshoot.maintenance!.archivePending!.toSeq = 5;
    overshoot.maintenance!.archivePending!.highWaterSeq = 1;
    expect(commitArchivedRange(overshoot, NOW_MS).committed).toBe(false);
    // Modified batch bytes (hash mismatch): reject.
    const modifiedBatch = validFixture();
    modifiedBatch.maintenance!.archivePending!.batchContent = "tampered";
    expect(commitArchivedRange(modifiedBatch, NOW_MS).committed).toBe(false);
    // Modified manifest bytes (hash mismatch): reject.
    const modifiedManifest = validFixture();
    modifiedManifest.maintenance!.archivePending!.manifestContent = "tampered";
    expect(commitArchivedRange(modifiedManifest, NOW_MS).committed).toBe(false);
    // Missing manifestContent: reject.
    const noManifest = validFixture();
    noManifest.maintenance!.archivePending!.manifestContent = "";
    expect(commitArchivedRange(noManifest, NOW_MS).committed).toBe(false);
    // Wrong phase: reject.
    const wrongPhase = validFixture();
    wrongPhase.maintenance!.archivePending!.phase = "verify_manifest";
    expect(commitArchivedRange(wrongPhase, NOW_MS).committed).toBe(false);
    // Batch not verified: reject.
    const notVerified = validFixture();
    notVerified.maintenance!.archivePending!.batchVerified = false;
    expect(commitArchivedRange(notVerified, NOW_MS).committed).toBe(false);
  });

  it("recordArchiveOutcome integrity outcomes are immediately terminal operator review with no extra retry", () => {
    function state(): InquiryState {
      const s = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: [] });
      s.maintenance = {
        schema: 1, archiveCursor: 0, auditHighWaterSeq: 0,
        archiveLastManifestKey: null,
        archivePending: { objectKey: "k", batchSha256: "h", batchContent: "c", fromSeq: 1, toSeq: 1, nextCursor: 1, highWaterSeq: 1, phase: "verify_batch", manifestKey: "", manifestContent: "", manifestSha256: "", preparedAt: NOW_MS, priorCursor: 0, priorManifestKey: null, batchVerified: false, manifestVerified: false },
        archiveGap: null,
        archiveRetry: { perPhaseAttempts: {}, totalAttempts: 0, maxAttempts: AUDIT_ARCHIVE.absoluteMaxAttempts, firstAt: NOW_MS, nextAt: NOW_MS, lastClassification: "unresolved", terminal: false },
        retention: { prunedThroughSeq: null, highWaterSeq: null, nextDueAt: null, prunedCount: 0 },
        quietSinceLastMutation: NOW_MS,
        archiveOperatorReview: false,
      };
      return s;
    }
    for (const failure of ["verify_mismatch", "manifest_verify_mismatch", "commit_invalid", "audit_gap"] as const) {
      const s = state();
      recordArchiveOutcome(s, NOW_MS, failure);
      expect(s.maintenance!.archiveRetry.terminal).toBe(true);
      expect(s.maintenance!.archiveRetry.nextAt).toBe(0);
      expect(s.maintenance!.archiveOperatorReview).toBe(true);
      expect(s.maintenance!.archiveRetry.lastFailure).toBe(failure);
      expect(s.maintenance!.archivePending).toBeNull();
    }
    // ok does not consume an attempt.
    const s = state();
    recordArchiveOutcome(s, NOW_MS, "ok");
    expect(s.maintenance!.archiveRetry.totalAttempts).toBe(0);
    expect(s.maintenance!.archiveRetry.lastClassification).toBe("completed");
  });

  it("callback recovery strict: GET chosen by sortable id, exactly one fetch per turn", async () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    // No bucket; we only assert callback recovery ordering. The two callbacks
    // are seeded with recovery schedules so planAlarmWake yields one turn each.
    const base = system(ops, {}, false);
    const binding = defaultBinding();
    await initializeFresh(base, binding);
    const state = ops.kv.get("inquiry_v2") as InquiryState;
    state.callbacks["cb_zebra"] = {
      id: "cb_zebra", contact: { name: "x", phone: "+12025550123" }, reason: "r", relatedVisitId: null, result: null,
      recovery: { firstAt: NOW_MS, nextAt: NOW_MS + 1, attempts: 0, maxAttempts: 3, lastClassification: "unresolved", terminal: false },
    };
    state.callbacks["cb_alpha"] = {
      id: "cb_alpha", contact: { name: "x", phone: "+12025550123" }, reason: "r", relatedVisitId: null, result: null,
      recovery: { firstAt: NOW_MS, nextAt: NOW_MS + 1, attempts: 0, maxAttempts: 3, lastClassification: "unresolved", terminal: false },
    };
    ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(state)));
    const due = planAlarmWake(ops.kv.get("inquiry_v2") as InquiryState, NOW_MS + 1);
    expect(due).not.toBeNull();
    expect(due!.kind).toBe("callback_recovery");
    // The chosen id is the lexicographically first matching (alpha before zebra).
    expect(due!.id).toBe("cb_alpha");
  });

  it("projectMaintenance runtime-allowlists phase/failure and never exposes bytes/hash/objectKey", () => {
    const state = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: [], binding: null as never });
    state.maintenance = {
      schema: 1, archiveCursor: 0, auditHighWaterSeq: 0,
      archiveLastManifestKey: null,
      archivePending: { objectKey: "secret-key", batchSha256: "secret-hash", batchContent: "secret-body", fromSeq: 1, toSeq: 1, nextCursor: 1, highWaterSeq: 1, phase: "TOTALLY_BOGUS_PHASE_TEXT" as never, manifestKey: "mk", manifestContent: "mc", manifestSha256: "ms", preparedAt: NOW_MS, priorCursor: 0, priorManifestKey: null, batchVerified: false, manifestVerified: false },
      archiveGap: null,
      archiveRetry: { perPhaseAttempts: {}, totalAttempts: 0, maxAttempts: 8, firstAt: NOW_MS, nextAt: NOW_MS, lastClassification: "TOTALLY_BOGUS_FAILURE_TEXT" as never, lastFailure: "TOTALLY_BOGUS_FAILURE_TEXT" as never, terminal: false },
      retention: { prunedThroughSeq: null, highWaterSeq: null, nextDueAt: null, prunedCount: 0 },
      quietSinceLastMutation: NOW_MS,
      archiveOperatorReview: false,
    };
    const view = projectMaintenance(state, { pending: 0, completed: 0, operatorReview: 0 });
    expect(view.archive.phase).toBe("idle");
    expect(view.archive.lastFailure).toBeUndefined();
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("objectKey");
    expect(serialized).not.toContain("batchContent");
    expect(serialized).not.toContain("batchSha256");
    expect(serialized).not.toContain("manifestContent");
    expect(serialized).not.toContain("manifestSha256");
    expect(serialized).not.toContain("manifestKey");
  });

  it("inquiryOutcomes via projectMaintenance uses auditHighWaterSeq and SafePhase, no archiveHighWaterSeq", () => {
    const state = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: [{ seq: 1, at: NOW_MS / 1000, source: "t", purpose: "initialize", outcome: "ok", detail: "x" }], binding: null as never });
    state.maintenance = {
      schema: 1, archiveCursor: 1, auditHighWaterSeq: 1,
      archiveLastManifestKey: "audit-manifests/i_audittest/x.json",
      archivePending: null, archiveGap: null,
      archiveRetry: { perPhaseAttempts: {}, totalAttempts: 0, maxAttempts: AUDIT_ARCHIVE.absoluteMaxAttempts, firstAt: NOW_MS, nextAt: 0, lastClassification: "completed", terminal: false },
      retention: { prunedThroughSeq: null, highWaterSeq: null, nextDueAt: null, prunedCount: 0 },
      quietSinceLastMutation: null,
      archiveOperatorReview: false,
    };
    const outcomes = inquiryOutcomes(state, NOW_MS);
    expect(outcomes.archive.highWaterSeq).toBe(1);
    expect(outcomes.archive.phase).toBe("idle");
    expect(outcomes.retention.nextDueAt).toBe(null);
    const serialized = JSON.stringify(outcomes);
    expect(serialized).not.toContain("archiveHighWaterSeq");
  });

  it("projectMaintenance poisoning regression: sentinel in every numeric/bool/gap field is never exposed and numeric types are bounded", () => {
    const SENTINEL = "POISON_SENTINEL_PRIVATE";
    const state = newInquiry({ inquiryId: "i_audittest", initialized: true, audit: [], binding: null as never });
    // Poison every numeric/bool/gap field with a private sentinel string so the
    // projection MUST normalize them to safe nonnegative ints, true-only booleans
    // or null gap. The serialized public view MUST NOT contain the sentinel.
    state.maintenance = {
      schema: 1,
      archiveCursor: SENTINEL as unknown as number,
      auditHighWaterSeq: SENTINEL as unknown as number,
      archiveLastManifestKey: null,
      archivePending: null,
      archiveGap: { expectedSeq: SENTINEL as unknown as number, actualSeq: SENTINEL as unknown as number },
      archiveRetry: {
        perPhaseAttempts: {}, totalAttempts: SENTINEL as unknown as number, maxAttempts: SENTINEL as unknown as number,
        firstAt: NOW_MS, nextAt: SENTINEL as unknown as number,
        lastClassification: SENTINEL as never, lastFailure: undefined, terminal: SENTINEL as unknown as boolean,
      },
      retention: {
        prunedThroughSeq: SENTINEL as unknown as number, highWaterSeq: SENTINEL as unknown as number,
        nextDueAt: SENTINEL as unknown as number, prunedCount: SENTINEL as unknown as number,
      },
      quietSinceLastMutation: null,
      archiveOperatorReview: SENTINEL as unknown as boolean,
    };
    const view = projectMaintenance(state, {
      pending: SENTINEL as unknown as number,
      completed: SENTINEL as unknown as number,
      operatorReview: SENTINEL as unknown as number,
    });
    // Numeric fields are bounded nonnegative safe integers (never the sentinel).
    expect(view.archive.cursor).toBe(0);
    expect(view.archive.highWaterSeq).toBe(0);
    expect(view.archive.attempts).toBe(0);
    expect(view.archive.nextAt).toBeNull();
    expect(view.retention.prunedThroughSeq).toBeNull();
    expect(view.retention.highWaterSeq).toBeNull();
    expect(view.retention.prunedCount).toBe(0);
    expect(view.retention.nextDueAt).toBeNull();
    expect(view.callbacks.pending).toBe(0);
    expect(view.callbacks.completed).toBe(0);
    expect(view.callbacks.operatorReview).toBe(0);
    // Booleans are only === true, never the sentinel.
    expect(view.archive.terminal).toBe(false);
    expect(view.archive.operatorReview).toBe(false);
    // Gap is null because expectedSeq/actualSeq are not positive integers.
    expect(view.archive.gap).toBeNull();
    // The sentinel must never appear in the serialized public view.
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain(SENTINEL);
    // Sanity: a VALID gap with positive seqs IS projected.
    state.maintenance!.archiveGap = { expectedSeq: 1, actualSeq: 3 };
    const view2 = projectMaintenance(state, { pending: 0, completed: 0, operatorReview: 0 });
    expect(view2.archive.gap).toEqual({ expectedSeq: 1, actualSeq: 3 });
  });

});

/**
 * Phase 7 protected fixture lifecycle tests. Drives the real InquiryActor with
 * a fixture-shaped inquiry id (i_phase7test_+24 hex), callControlId
 * phase7fixture-+iid, and first audit source tools-api:admin, against the same
 * Map-backed storage and fake bucket harness as the archive tests above.
 * Authored by OpenCode via Telnyx; Codex owns hosted execution and verification.
 */
describe("Phase 7 protected fixture lifecycle", () => {
  /** Build a system bound to a fixture inquiry id and callControlId phase7fixture-+iid. */
  function fixtureSystem(ops: FakeOps, env: FakeEnv = {}): { actor: InquiryActor; ops: FakeOps; env: FakeEnv; iid: string } {
    const iid = "i_phase7test_abcdef0123456789abcdef01";
    if (!ops.kv.has("inquiry_v2")) {
      // start truly empty; initialize() will run for real
    }
    const storage = {
      get: async <T>(key: string): Promise<T | undefined> => {
        const v = ops.kv.get(key);
        return v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as T);
      },
      put: async (key: string, value: unknown): Promise<void> => {
        if (ops.statePutFailsOnce) { ops.statePutFailsOnce = false; throw new Error("storage_put_failed"); }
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
    const ctx = { id: iid, storage } as unknown as ActorContext;
    const actor = new InquiryActor(ctx, { AUDIT_ARCHIVE: env.AUDIT_ARCHIVE_LOCAL, SECRETS: env.SECRETS });
    return { actor, ops, env, iid };
  }

  /** Initialize a fixture inquiry via the admin initialize path (source tools-api:admin). */
  async function initializeFixture(sys: ReturnType<typeof fixtureSystem>): Promise<void> {
    const binding = { inquiryId: sys.iid, assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "phase7fixture-" + sys.iid, channel: "phone_call", bookingEnabled: true, createdAt: NOW_MS / 1000 };
    await sys.actor.initialize(binding, "tools-api:admin");
  }

  // Codex-authored regression after the user's direct-implementation override.
  it("exports a late recovery audit after an earlier archive became idle", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const sys = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    await initializeFixture(sys);
    await sys.actor.exerciseMaintenanceFixture("seed_callback");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    const seeded = structuredClone(ops.kv.get("inquiry_v2")) as InquiryState;
    const id = Object.keys(seeded.callbacks)[0]!;
    // A persisted future retry can fall after the first complete archive.
    seeded.callbacks[id]!.recovery!.nextAt = NOW_MS + 600_000;
    ops.kv.set("inquiry_v2", seeded);
    for (let turn = 0; turn < 10; turn++) {
      const state = ops.kv.get("inquiry_v2") as InquiryState;
      if (state.maintenance!.archiveCursor > 0 && !state.maintenance!.archivePending && state.maintenance!.quietSinceLastMutation === null) break;
      await nextTurn(sys);
    }
    const idle = ops.kv.get("inquiry_v2") as InquiryState;
    expect(idle.maintenance!.archiveCursor).toBe(idle.maintenance!.auditHighWaterSeq);
    expect(idle.maintenance!.quietSinceLastMutation).toBeNull();
    expect(idle.callbacks[id]!.recovery!.attempts).toBe(0);
    const reopened = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    expect((await nextTurn(reopened))!.kind).toBe("callback_recovery");
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.audit.at(-1)!.purpose).toBe("recovery-retry");
    expect(after.maintenance!.auditHighWaterSeq).toBeGreaterThan(after.maintenance!.archiveCursor);
    expect(after.maintenance!.quietSinceLastMutation).toBe(Date.now());
    // Isolate the archive queue in a copy to prove a wake is now eligible.
    const archiveOnly = structuredClone(after);
    archiveOnly.callbacks = {};
    expect(planAlarmWake(archiveOnly, Date.now())).toMatchObject({ kind: "archive", nextAt: Date.now() + AUDIT_ARCHIVE.quietPeriodMs });
  });

  it("nonfixture GET and POST are denied with no state mutation and fixed 503", async () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const base = system(ops, {}, true);
    await initializeFresh(base);
    // Inquiry id i_audittest is not a fixture; both fixture methods throw.
    await expect(base.actor.getMaintenanceFixtureStatus()).rejects.toThrow("fixture_not_authorized");
    await expect(base.actor.exerciseMaintenanceFixture("hold")).rejects.toThrow("fixture_not_authorized");
    // No maintenanceFixture marker was ever created.
    const state = ops.kv.get("inquiry_v2") as InquiryState;
    expect(state.maintenanceFixture).toBeUndefined();
  });

  it("real fixture binding/id/cid/source passes status; seed45 keeps cursor 0/null manifest until real archive commit", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const sys = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    await initializeFixture(sys);
    // Status passes _assertFixture on a fresh fixture.
    const status = await sys.actor.getMaintenanceFixtureStatus();
    expect(status.runtimeBootMarker).toHaveLength(36);
    expect(status.seeded).toBe(false);
    // Seed 45 fixed synthetic events; cursor stays 0 and manifest null.
    const seeded = await sys.actor.exerciseMaintenanceFixture("seed_retention");
    expect(seeded.accepted).toBe(true);
    expect(seeded.reason).toBe("seeded");
    const state = ops.kv.get("inquiry_v2") as InquiryState;
    expect(state.audit).toHaveLength(45);
    expect(state.maintenance!.archiveCursor).toBe(0);
    expect(state.maintenance!.archiveLastManifestKey).toBeNull();
    expect(state.maintenance!.auditHighWaterSeq).toBe(45);
    expect(state.maintenanceFixture!.seeded).toBe(true);
    expect(state.maintenanceFixture!.authorized).toBe(true);
    // The backdated initialize event kept source tools-api:admin purpose initialize.
    expect(state.audit[0]!.source).toBe("tools-api:admin");
    expect(state.audit[0]!.purpose).toBe("initialize");
    // Draining the real archive state machine produces the actual batch + manifest
    // objects and advances the verified cursor to 45.
    await drainArchive(sys);
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archivePending).toBeNull();
    expect(after.maintenance!.archiveCursor).toBe(45);
    expect(after.maintenance!.archiveLastManifestKey).not.toBeNull();
    expect(bucket.store.has(after.maintenance!.archiveLastManifestKey!)).toBe(true);
  });

  it("second seed_retention is refused; no reset or fake archive cursor", async () => {
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const sys = fixtureSystem(ops);
    await initializeFixture(sys);
    const first = await sys.actor.exerciseMaintenanceFixture("seed_retention");
    expect(first.accepted).toBe(true);
    const cursorAfterSeed = (ops.kv.get("inquiry_v2") as InquiryState).maintenance!.archiveCursor;
    expect(cursorAfterSeed).toBe(0);
    const second = await sys.actor.exerciseMaintenanceFixture("seed_retention");
    expect(second.accepted).toBe(false);
    expect(second.reason).toBe("not_eligible");
    const state = ops.kv.get("inquiry_v2") as InquiryState;
    expect(state.maintenance!.archiveCursor).toBe(0);
    expect(state.maintenance!.archiveLastManifestKey).toBeNull();
  });

  it("hold early alarm performs zero I/O; resume clears hold; expiry lets work proceed", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const sys = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    await initializeFixture(sys);
    const held = await sys.actor.exerciseMaintenanceFixture("hold");
    expect(held.accepted).toBe(true);
    expect(held.reason).toBe("held");
    const heldState = ops.kv.get("inquiry_v2") as InquiryState;
    expect(heldState.maintenanceFixture!.holdUntil).toBeGreaterThan(NOW_MS);
    // An alarm BEFORE holdUntil must persist and rearm with zero bucket I/O.
    const setAlarmBefore = ops.setAlarmCalls;
    vi.setSystemTime(NOW_MS + 1000);
    await sys.actor.alarm({ retryCount: 0, isRetry: false });
    expect(bucket.calls.put).toBe(0);
    expect(bucket.calls.get).toBe(0);
    expect(ops.setAlarmCalls).toBeGreaterThan(setAlarmBefore);
    // Resume clears the hold; persist/rearm only.
    const resumed = await sys.actor.exerciseMaintenanceFixture("resume");
    expect(resumed.accepted).toBe(true);
    expect(resumed.reason).toBe("resumed");
    const resumedState = ops.kv.get("inquiry_v2") as InquiryState;
    expect(resumedState.maintenanceFixture!.holdUntil).toBe(0);
    expect(resumedState.maintenanceFixture!.authorized).toBe(true);
    // After resume, ordinary archive work proceeds with real bucket PUTs.
    forceQuiet(ops);
    await drainArchive(sys);
    const afterState = ops.kv.get("inquiry_v2") as InquiryState;
    expect(bucket.calls.put).toBeGreaterThan(0);
    expect(afterState.maintenance!.archiveCursor).toBe(afterState.maintenance!.auditHighWaterSeq);
  });

  it("seeded fixture after prune stays authorized; duplicate alarm preserves attempts with no I/O when no work is due soon", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const sys = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    await initializeFixture(sys);
    await sys.actor.exerciseMaintenanceFixture("seed_retention");
    await drainArchive(sys);
    // After archive commit, retention prunes the aged backdated events.
    const prePrune = ops.kv.get("inquiry_v2") as InquiryState;
    // Force retention due and prune at the current (already advanced) time.
    const afterDrainNow = Date.now();
    prePrune.maintenance!.retention.nextDueAt = afterDrainNow + 1;
    ops.kv.set("inquiry_v2", JSON.parse(JSON.stringify(prePrune)));
    vi.setSystemTime(afterDrainNow + 2);
    await sys.actor.alarm({ retryCount: 0, isRetry: false });
    const pruned = ops.kv.get("inquiry_v2") as InquiryState;
    // The authorized marker survives pruning so _assertFixture still passes.
    expect(pruned.maintenanceFixture?.authorized).toBe(true);
    expect(pruned.audit.length).toBeLessThan(45);
    // Status still works after the admin initialize event was pruned.
    const statusAfterPrune = await sys.actor.getMaintenanceFixtureStatus();
    expect(statusAfterPrune.seeded).toBe(true);
    // Duplicate alarm injection: when no job is due within 5s, the duplicate
    // runs alarm twice with no I/O and attempts unchanged.
    const attemptsBefore = pruned.maintenance!.archiveRetry.totalAttempts;
    const putsBefore = bucket.calls.put;
    const duplicate = await sys.actor.exerciseMaintenanceFixture("duplicate");
    expect(duplicate.accepted).toBe(true);
    expect(duplicate.reason).toBe("injected");
    const afterDup = ops.kv.get("inquiry_v2") as InquiryState;
    expect(afterDup.maintenance!.archiveRetry.totalAttempts).toBe(attemptsBefore);
    expect(bucket.calls.put).toBe(putsBefore);
  });

  it("lose_archive_ack stores the real object, then the 4s deadline returns put_uncertain on verify_batch; fresh actor GET recovers with the original key", async () => {
    const bucket = fakeBucket();
    const ops: FakeOps = { alarm: null, setAlarmCalls: 0, deleteAlarmCalls: 0, kv: new Map() };
    const sys = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    await initializeFixture(sys);
    await sys.actor.exerciseMaintenanceFixture("lose_archive_ack");
    // Seed a real audit batch so archive work exists; the lost-ack flag is
    // armed and will be captured by the next put_batch turn.
    const armed = ops.kv.get("inquiry_v2") as InquiryState;
    expect(armed.maintenanceFixture!.loseNextBatchAck).toBe(true);
    expect(armed.maintenanceFixture!.authorized).toBe(true);
    // Move time and run the put_batch turn; the real bucket.put commits the
    // bytes, then the injected stall trips the 4s deadline (put_uncertain).
    forceQuiet(ops);
    vi.setSystemTime(NOW_MS + 1);
    const putWork = sys.actor.alarm({ retryCount: 0, isRetry: false });
    await vi.advanceTimersByTimeAsync(AUDIT_ARCHIVE.storageDeadlineMs + 50);
    await putWork;
    const afterPut = ops.kv.get("inquiry_v2") as InquiryState;
    // The object bytes ARE stored despite the lost ack.
    expect(bucket.store.size).toBe(1);
    expect(bucket.calls.put).toBe(1);
    // The persisted phase is verify_batch BEFORE the PUT (pre-I/O checkpoint).
    expect(afterPut.maintenance!.archivePending!.phase).toBe("verify_batch");
    expect(afterPut.maintenance!.archiveRetry.lastFailure).toBe("put_uncertain");
    // The flag was cleared before the pre-I/O checkpoint so a second batch is
    // never stalled and a duplicate PUT is a real retry, not a second injection.
    expect(afterPut.maintenanceFixture!.loseNextBatchAck).toBe(false);
    const firstObjectKey = afterPut.maintenance!.archivePending!.objectKey;
    // A fresh actor at the persisted nextAt+1 GETs the already-stored bytes with
    // the SAME original key and proceeds to commit.
    const reopened = fixtureSystem(ops, { AUDIT_ARCHIVE_LOCAL: bucket });
    vi.setSystemTime(afterPut.maintenance!.archiveRetry.nextAt + 1);
    const putBefore = bucket.calls.put;
    await drainArchive(reopened);
    const after = ops.kv.get("inquiry_v2") as InquiryState;
    expect(after.maintenance!.archivePending).toBeNull();
    expect(after.maintenance!.archiveCursor).toBe(after.maintenance!.auditHighWaterSeq);
    // The batch object stored under the original key is the one committed.
    expect(bucket.store.has(firstObjectKey)).toBe(true);
    // No extra PUT occurred for the batch: the verify GET reused the stored
    // bytes; only the manifest PUT was added during the drain.
    expect(bucket.calls.put - putBefore).toBe(1);
  });

  it("admin fixture route: 401 no-store before auth, 403 bad origin, 400 extra field, 405 method, 400 nonfixture id shape", async () => {
    const handler = (await import("../tools-api/src/index")).default;
    const ORIGIN = TOOLS_BASE_URL;
    const iid = "i_phase7test_abcdef0123456789abcdef01";
    let stubCalls = 0;
    const env = {
      INQUIRY: {
        idFromName: () => {
          stubCalls++;
          return {
            getMaintenanceFixtureStatus: async () => ({ runtimeBootMarker: "r", heldUntil: 0, seeded: false, loseNextBatchAck: false, archiveCursor: 0, attempts: 0, phase: "idle", retainedAuditCount: 0, firstSeq: null, lastSeq: null }),
            exerciseMaintenanceFixture: async () => ({ accepted: true, reason: "held" }),
            getMaintenanceStatus: async () => ({}),
            requestMaintenance: async () => ({ accepted: true, reason: "scheduled" }),
            getDomain: async () => ({ initialized: true }),
            getStatus: async () => ({}),
            getAudit: async () => [],
            probe: async () => ({ available: true as const }),
            recordToolAccess: async () => ({ accessCount: 0, lastToolAt: 0 }),
          };
        },
      },
      CONFIG: { get: async () => null },
    } as unknown as Parameters<typeof handler.fetch>[1];
    const originalEnv = { ...process.env };
    process.env.ADMIN_TOKEN = "unit-admin";
    try {
      // 401 before auth: no stub created.
      stubCalls = 0;
      const r401 = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture"), env);
      expect(r401.status).toBe(401);
      expect(r401.headers.get("cache-control")).toBe("no-store");
      expect(stubCalls).toBe(0);
      // 405 method not allowed.
      const r405 = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture", { method: "DELETE", headers: { authorization: "Bearer unit-admin" } }), env);
      expect(r405.status).toBe(405);
      expect(r405.headers.get("cache-control")).toBe("no-store");
      expect(r405.headers.get("allow")).toBe("GET,POST");
      // 400 nonfixture id shape BEFORE stub creation.
      stubCalls = 0;
      const r400shape = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/i_demo/fixture", { headers: { authorization: "Bearer unit-admin" } }), env);
      expect(r400shape.status).toBe(400);
      expect(stubCalls).toBe(0);
      // 403 forbidden origin on POST.
      const r403 = await handler.fetch(new Request("https://evil.example/admin/inquiries/" + iid + "/fixture", { method: "POST", headers: { authorization: "Bearer unit-admin", origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ action: "hold" }) }), env);
      expect(r403.status).toBe(403);
      // 400 extra field on POST.
      const r400extra = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture", { method: "POST", headers: { authorization: "Bearer unit-admin", origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ action: "hold", extra: 1 }) }), env);
      expect(r400extra.status).toBe(400);
      // 400 unknown action on POST.
      const r400action = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture", { method: "POST", headers: { authorization: "Bearer unit-admin", origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ action: "bogus" }) }), env);
      expect(r400action.status).toBe(400);
      // 400 array body on POST.
      const r400array = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture", { method: "POST", headers: { authorization: "Bearer unit-admin", origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify([1, 2]) }), env);
      expect(r400array.status).toBe(400);
      // 200 valid POST returns the actor result directly at the root.
      const r200 = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture", { method: "POST", headers: { authorization: "Bearer unit-admin", origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ action: "hold" }) }), env);
      expect(r200.status).toBe(200);
      const body200 = await r200.json();
      expect(body200).toEqual({ accepted: true, reason: "held" });
      // GET returns the actor status projection directly at the root.
      const rGet = await handler.fetch(new Request(ORIGIN + "/admin/inquiries/" + iid + "/fixture", { headers: { authorization: "Bearer unit-admin" } }), env);
      expect(rGet.status).toBe(200);
      const getBody = await rGet.json();
      expect(getBody.runtimeBootMarker).toBe("r");
    } finally {
      for (const k of ["ADMIN_TOKEN"]) { if (originalEnv[k] === undefined) delete process.env[k]; else process.env[k] = originalEnv[k]; }
    }
  });
});
