// Phase 7 audit archive and retention policy. Pure, deterministic, no I/O.
// Authored by OpenCode via Telnyx; correctness preserved by Codex review.
//
// This module prepares archive batches using the existing prepareAuditBatch
// helper, drives an explicit per-phase archive state machine, and computes
// safe retention decisions. It DOES NOT perform storage operations itself:
// the actor performs exactly one external storage op per alarm turn, after
// persisting the next stage. All state is additive and optional, and an actor
// with no maintenance metadata must start work through an ordinary mutation,
// never a probe.
//
// No em dashes in this file.

import { createHash } from "node:crypto";
import { prepareAuditBatch } from "./audit-export";
import type { AuditEvent } from "./types";
import type { CallbackOperation, InquiryOperation, InquiryState } from "./inquiry-state";

/** Fixed classifications only. No raw SDK/error/header/body content. */
export type ArchiveFailure =
  | "missing_binding"
  | "deadline"
  | "put_uncertain"
  | "verify_not_found"
  | "verify_mismatch"
  | "manifest_put_uncertain"
  | "manifest_verify_not_found"
  | "manifest_verify_mismatch"
  | "commit_invalid"
  | "audit_gap"
  | "internal";

/** Per-phase archive state. Each phase is a separate alarm turn. */
export type ArchivePhase =
  | "idle"
  | "put_batch"
  | "verify_batch"
  | "put_manifest"
  | "verify_manifest"
  | "commit_cursor";

/** Phase attempts/backoff for archive work, ending in operator_review. */
export interface ArchiveRetry {
  perPhaseAttempts: Partial<Record<ArchivePhase, number>>;
  totalAttempts: number;
  maxAttempts: number;
  firstAt: number;
  nextAt: number;
  lastClassification: "unresolved" | "operator_review" | "completed" | ArchiveFailure | null;
  lastFailure?: ArchiveFailure;
  terminal: boolean;
}

export const AUDIT_ARCHIVE = {
  quietPeriodMs: 30_000,
  retentionAgeSec: 7 * 24 * 60 * 60,
  minRetainedTail: 20,
  manifestPrefix: "audit-manifests",
  batchLimit: 100,
  /** Unified soft max attempts; beginArchiveAttempt enforces the absolute 24 ceiling. */
  maxArchiveAttempts: 24,
  /** Unified max age for any pending archive: 30 minutes. */
  maxArchiveAgeMs: 30 * 60_000,
  baseBackoffMs: 30_000,
  storageDeadlineMs: 4_000,
  retentionWakeMs: 60 * 60 * 1000,
  /** Hard ceiling on total archive attempts before operator review. */
  absoluteMaxAttempts: 24,
  /** Age after which any pending archive is forced to operator review regardless of attempts. */
  pendingMaxAgeMs: 30 * 60_000,
} as const;

/** Pending archive task. Frozen bytes/keys generated ONCE; reused across retries. */
export interface ArchivePending {
  /** Frozen content-addressed batch key. Never overwritten. */
  objectKey: string;
  /** sha256 of the batch bytes (UTF-8). Immutable. */
  batchSha256: string;
  /** Frozen batch content bytes. Stable across duplicate/restart. */
  batchContent: string;
  fromSeq: number;
  toSeq: number;
  nextCursor: number;
  highWaterSeq: number;
  phase: ArchivePhase;
  /** Immutable manifest key, frozen when manifest bytes were first generated. */
  manifestKey: string;
  /** Frozen manifest bytes (generated ONCE during put_manifest). */
  manifestContent: string;
  /** sha256 of the frozen manifest bytes. */
  manifestSha256: string;
  /** preparedAt timestamp baked into manifest bytes and immutable after freeze. */
  preparedAt: number;
  /** Prior cursor this batch was planned against, so commit can verify integrity. */
  priorCursor: number;
  /** Prior manifest key, null for the first segment. */
  priorManifestKey: string | null;
  /** True once both batches and manifest bytes were verified before commit. */
  batchVerified: boolean;
  manifestVerified: boolean;
}

/** Visible gap discovered while planning an archive range. */
export interface ArchiveGapInfo { expectedSeq: number; actualSeq: number }

export interface RetentionMeta {
  /** Highest sequence that has been pruned from this actor's audit array. */
  prunedThroughSeq: number | null;
  /** Highest audit seq seen at last prune calculation (separate from cursor). */
  highWaterSeq: number | null;
  /** Next retention alarm wake time, or null. */
  nextDueAt: number | null;
  /** Total events removed across this inquiry's history. */
  prunedCount: number;
}

/** Additive maintenance metadata on an inquiry state. Optional and safe. */
export interface MaintenanceState {
  schema: 1;
  archiveCursor: number;
  /** Bounded by audit high-water, not the seq counter, so pruning stays safe. */
  auditHighWaterSeq: number;
  archiveLastManifestKey: string | null;
  archivePending: ArchivePending | null;
  archiveGap: ArchiveGapInfo | null;
  archiveRetry: ArchiveRetry;
  retention: RetentionMeta;
  /** Quiet timer for post-mutation export scheduling; never null after init. */
  quietSinceLastMutation: number | null;
  archiveOperatorReview: boolean;
}

/** Allowlisted projection fields. Strings are bounded/phase names, not arbitrary text. */
export type SafePhase = ArchivePhase | "idle";
export type SafeFailure = ArchiveFailure | "audit_gap";

/** Fixed set of valid archive phase names for runtime allowlisting. */
const ARCHIVE_PHASE_NAMES: ReadonlySet<string> = new Set<ArchivePhase>(["idle", "put_batch", "verify_batch", "put_manifest", "verify_manifest", "commit_cursor"]);
/** Fixed set of valid archive failure names for runtime allowlisting. */
const ARCHIVE_FAILURE_NAMES: ReadonlySet<string> = new Set<ArchiveFailure | "audit_gap">(["missing_binding", "deadline", "put_uncertain", "verify_not_found", "verify_mismatch", "manifest_put_uncertain", "manifest_verify_not_found", "manifest_verify_mismatch", "commit_invalid", "audit_gap", "internal"]);

/** Normalize an untrusted value to a nonnegative safe integer or null. */
function safeNonNegInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  return null;
}

/** Normalize an untrusted gap to a valid { expectedSeq, actualSeq } or null. */
function safeGap(value: unknown): { expectedSeq: number; actualSeq: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const expectedSeq = safeNonNegInt(obj.expectedSeq);
  const actualSeq = safeNonNegInt(obj.actualSeq);
  if (expectedSeq === null || expectedSeq <= 0 || actualSeq === null || actualSeq <= 0) return null;
  return { expectedSeq, actualSeq };
}

export interface MaintenanceView {
  archive: {
    enabled: boolean;
    cursor: number;
    highWaterSeq: number;
    hasPending: boolean;
    phase: SafePhase;
    attempts: number;
    terminal: boolean;
    operatorReview: boolean;
    lastManifestCommitted: boolean;
    lastFailure?: SafeFailure;
    gap: { expectedSeq: number; actualSeq: number } | null;
    nextAt: number | null;
  };
  retention: {
    available: boolean;
    prunedThroughSeq: number | null;
    highWaterSeq: number | null;
    prunedCount: number;
    nextDueAt: number | null;
  };
  callbacks: { autoRecovery: boolean; pending: number; completed: number; operatorReview: number };
}

export function newMaintenance(now: number): MaintenanceState {
  return {
    schema: 1,
    archiveCursor: 0,
    auditHighWaterSeq: 0,
    archiveLastManifestKey: null,
    archivePending: null,
    archiveGap: null,
    archiveRetry: { perPhaseAttempts: {}, totalAttempts: 0, maxAttempts: AUDIT_ARCHIVE.maxArchiveAttempts, firstAt: now, nextAt: now, lastClassification: "unresolved", terminal: false },
    retention: { prunedThroughSeq: null, highWaterSeq: null, nextDueAt: null, prunedCount: 0 },
    quietSinceLastMutation: now,
    archiveOperatorReview: false,
  };
}

function manifestKey(inquiryId: string, fromSeq: number, toSeq: number, sha256: string): string {
  return `${AUDIT_ARCHIVE.manifestPrefix}/${inquiryId}/${fromSeq}-${toSeq}-${sha256}.json`;
}

export interface ArchiveManifestRecord {
  schema: 1;
  inquiryId: string;
  fromSeq: number;
  toSeq: number;
  sha256: string;
  objectKey: string;
  priorCursor: number;
  priorManifestKey: string | null;
  preparedAt: number;
}

export function serializeManifest(m: ArchiveManifestRecord): string {
  const keys = ["schema", "inquiryId", "fromSeq", "toSeq", "sha256", "objectKey", "priorCursor", "priorManifestKey", "preparedAt"] as const;
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = (m as unknown as Record<string, unknown>)[k];
  return JSON.stringify(out);
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Begin or continue an archive task. Idempotent; never overwrites a pending body/key. */
export function planArchive(state: InquiryState, inquiryId: string, now: number): { maintenance: MaintenanceState | null; phase: ArchivePhase; advanced: boolean } {
  const maintenance: MaintenanceState = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance ?? newMaintenance(now);
  (state as InquiryState & { maintenance?: MaintenanceState }).maintenance = maintenance;

  const auditArr = state.audit;
  const highWater = auditArr.length ? auditArr[auditArr.length - 1].seq : 0;
  maintenance.auditHighWaterSeq = Math.max(maintenance.auditHighWaterSeq, highWater);

  if (maintenance.archivePending) {
    return { maintenance, phase: maintenance.archivePending.phase, advanced: false };
  }
  if (maintenance.archiveGap) {
    return { maintenance, phase: "idle", advanced: false };
  }

  if (maintenance.archiveCursor >= highWater) {
    // Nothing new. Clear a stale quiet timer so idle has no future archive wake.
    if (maintenance.quietSinceLastMutation !== null && now - maintenance.quietSinceLastMutation >= AUDIT_ARCHIVE.quietPeriodMs) {
      maintenance.quietSinceLastMutation = null;
    }
    return { maintenance, phase: "idle", advanced: false };
  }

  const result = prepareAuditBatch(inquiryId, auditArr, maintenance.archiveCursor, AUDIT_ARCHIVE.batchLimit);
  if (result.kind === "empty") {
    if ((result as Extract<typeof result, { kind: "empty" }>).nextCursor === maintenance.archiveCursor) return { maintenance, phase: "idle", advanced: false };
    maintenance.archiveCursor = (result as Extract<typeof result, { kind: "empty" }>).nextCursor;
    return { maintenance, phase: "idle", advanced: true };
  }
  if (result.kind === "gap") {
    const g = result as Extract<typeof result, { kind: "gap" }>;
    maintenance.archiveGap = { expectedSeq: g.expectedSeq, actualSeq: g.actualSeq };
    maintenance.archiveOperatorReview = true;
    maintenance.archiveRetry.terminal = true;
    maintenance.archiveRetry.lastClassification = "audit_gap";
    maintenance.archiveRetry.lastFailure = "audit_gap";
    maintenance.archiveRetry.nextAt = now;
    return { maintenance, phase: "idle", advanced: false };
  }
  const batch = result as Extract<typeof result, { kind: "batch" }>;
  // First manifest bytes are produced lazily by buildManifest at put_manifest time.
  // The manifestKey placeholder is overwritten ONCE when bytes are frozen.
  maintenance.archivePending = {
    objectKey: batch.objectKey,
    batchSha256: batch.sha256,
    batchContent: batch.content,
    fromSeq: batch.fromSeq,
    toSeq: batch.toSeq,
    nextCursor: batch.nextCursor,
    highWaterSeq: batch.highWaterSeq,
    phase: "put_batch",
    manifestKey: "",
    manifestContent: "",
    manifestSha256: "",
    preparedAt: now,
    priorCursor: maintenance.archiveCursor,
    priorManifestKey: maintenance.archiveLastManifestKey,
    batchVerified: false,
    manifestVerified: false,
  };
  maintenance.archiveRetry.perPhaseAttempts = {};
  maintenance.archiveRetry.totalAttempts = 0;
  maintenance.archiveRetry.firstAt = now;
  maintenance.archiveRetry.nextAt = now;
  maintenance.archiveRetry.lastClassification = "unresolved";
  maintenance.archiveRetry.lastFailure = undefined;
  maintenance.archiveRetry.terminal = false;
  return { maintenance, phase: "put_batch", advanced: true };
}

/** Freeze the manifest bytes ONCE if not already frozen; otherwise return existing. */
export function buildManifest(state: InquiryState, inquiryId: string, now: number): { manifestKey: string; manifestContent: string; manifestSha256: string } | null {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  const pending = maintenance?.archivePending;
  if (!maintenance || !pending) return null;
  if (pending.manifestContent) {
    return { manifestKey: pending.manifestKey, manifestContent: pending.manifestContent, manifestSha256: pending.manifestSha256 };
  }
  const record: ArchiveManifestRecord = {
    schema: 1,
    inquiryId,
    fromSeq: pending.fromSeq,
    toSeq: pending.toSeq,
    sha256: pending.batchSha256,
    objectKey: pending.objectKey,
    priorCursor: pending.priorCursor,
    priorManifestKey: pending.priorManifestKey,
    preparedAt: pending.preparedAt,
  };
  const manifestContent = serializeManifest(record);
  const manifestSha256 = sha256Hex(manifestContent);
  pending.manifestContent = manifestContent;
  pending.manifestSha256 = manifestSha256;
  pending.manifestKey = manifestKey(inquiryId, pending.fromSeq, pending.toSeq, manifestSha256);
  return { manifestKey: pending.manifestKey, manifestContent, manifestSha256 };
}

/**
 * Record a classification after a phase attempt. The integrity outcomes
 * (verify_mismatch, manifest_verify_mismatch, commit_invalid, audit_gap)
 * are immediately terminal operator review with fixed lastFailure and no
 * retry, since they consumed exactly one attempt before the I/O that
 * detected them. A successful "ok" or an explicit "operator_review" do not
 * consume an additional attempt. Bounded retry/backoff applies to other
 * failures, ending in operator_review on exhaustion.
 */
export function recordArchiveOutcome(state: InquiryState, now: number, failure: ArchiveFailure | "ok" | "operator_review"): void {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance) return;
  const retry = maintenance.archiveRetry;
  if (failure === "ok") {
    retry.lastClassification = "completed";
    retry.lastFailure = undefined;
    retry.terminal = false;
    // No future archive poll when nothing is pending.
    retry.nextAt = 0;
    return;
  }
  if (failure === "operator_review") {
    retry.terminal = true;
    retry.lastClassification = "operator_review";
    retry.nextAt = 0;
    maintenance.archiveOperatorReview = true;
    return;
  }
  // Integrity outcomes are immediately terminal: they consume exactly one
  // attempt before I/O and must not schedule an extra retry. audit_gap is
  // surfaced by planArchive before any attempt is consumed, so keep its
  // terminal handling without touching the attempt counter.
  if (failure === "verify_mismatch" || failure === "manifest_verify_mismatch" || failure === "commit_invalid" || failure === "audit_gap") {
    retry.lastFailure = failure;
    retry.lastClassification = failure;
    retry.terminal = true;
    retry.nextAt = 0;
    maintenance.archiveOperatorReview = true;
    maintenance.archivePending = null;
    return;
  }
  retry.lastFailure = failure;
  retry.lastClassification = failure;
  retry.totalAttempts += 1;
  if (maintenance.archivePending) {
    const per = retry.perPhaseAttempts[maintenance.archivePending.phase] ?? 0;
    retry.perPhaseAttempts[maintenance.archivePending.phase] = per + 1;
  }
  if (retry.totalAttempts >= retry.maxAttempts || now - retry.firstAt >= AUDIT_ARCHIVE.maxArchiveAgeMs) {
    retry.terminal = true;
    retry.lastClassification = "operator_review";
    retry.nextAt = 0;
    maintenance.archiveOperatorReview = true;
    return;
  }
  retry.nextAt = Math.min(now + AUDIT_ARCHIVE.baseBackoffMs, retry.firstAt + AUDIT_ARCHIVE.maxArchiveAgeMs);
}

/**
 * DURABLY consume one archive attempt AND fix the future nextAt BEFORE any
 * external I/O for the current pending phase. Callers MUST persist the
 * resulting state before issuing the external op so a crash before send leaves
 * a bounded wake rather than an unbounded default. Caps total attempts at
 * AUDIT_ARCHIVE.absoluteMaxAttempts. Does NOT advance the phase. Returns false
 * when the pending archive has already exhausted its bounded budget, in which
 * case the caller must not perform any external op.
 */
export function beginArchiveAttempt(state: InquiryState, now: number): boolean {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance) return false;
  const pending = maintenance.archivePending;
  const retry = maintenance.archiveRetry;
  if (!pending || retry.terminal) return false;
  // Enforce an absolute ceiling independent of the soft maxAttempts counter.
  if (retry.totalAttempts >= AUDIT_ARCHIVE.absoluteMaxAttempts || now - retry.firstAt >= AUDIT_ARCHIVE.pendingMaxAgeMs) {
    retry.terminal = true;
    retry.lastClassification = "operator_review";
    retry.nextAt = 0;
    maintenance.archiveOperatorReview = true;
    return false;
  }
  retry.totalAttempts += 1;
  const per = retry.perPhaseAttempts[pending.phase] ?? 0;
  retry.perPhaseAttempts[pending.phase] = per + 1;
  // Fix the next wake BEFORE the I/O. The caller advances the phase only after
  // a verified-or-failed outcome. recordArchiveOutcome for a pre-consumed
  // attempt is handled by recordArchiveAttemptOutcome below.
  retry.nextAt = Math.min(now + AUDIT_ARCHIVE.baseBackoffMs, retry.firstAt + AUDIT_ARCHIVE.maxArchiveAgeMs);
  return true;
}

/**
 * Record a failed attempt OUTCOME for a phase whose attempt was already
 * durably consumed by beginArchiveAttempt. Does NOT double-consume the
 * attempt counter; only fixes lastFailure/lastClassification and (where
 * appropriate) operator-review. Keeps the SAME pending phase and fixed
 * body/key so a crashed/restarted actor retries the identical PUT.
 */
export function recordArchiveAttemptOutcome(state: InquiryState, now: number, failure: ArchiveFailure): void {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance) return;
  const retry = maintenance.archiveRetry;
  if (retry.terminal) return;
  retry.lastFailure = failure;
  retry.lastClassification = failure;
  if (retry.totalAttempts >= retry.maxAttempts || now - retry.firstAt >= AUDIT_ARCHIVE.maxArchiveAgeMs) {
    retry.terminal = true;
    retry.lastClassification = "operator_review";
    retry.nextAt = 0;
    maintenance.archiveOperatorReview = true;
    return;
  }
  retry.nextAt = Math.min(now + AUDIT_ARCHIVE.baseBackoffMs, retry.firstAt + AUDIT_ARCHIVE.maxArchiveAgeMs);
}

/** Advance to the next phase and reset that phase's per-phase counter. */
export function advanceArchivePhase(state: InquiryState, now: number, nextPhase: ArchivePhase): void {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance || !maintenance.archivePending) return;
  maintenance.archivePending.phase = nextPhase;
  if (nextPhase === "commit_cursor") maintenance.archivePending.manifestVerified = true;
  if (nextPhase === "verify_batch") maintenance.archivePending.batchVerified = false;
  if (nextPhase === "verify_manifest") maintenance.archivePending.batchVerified = true;
  // Brief next wakeup so the new phase fires promptly.
  maintenance.archiveRetry.nextAt = Math.max(now + 1000, maintenance.archiveRetry.nextAt);
}

/** Mark batch bytes as verified after a successful verify_batch. */
export function markBatchVerified(state: InquiryState, now: number): void {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance || !maintenance.archivePending) return;
  maintenance.archivePending.batchVerified = true;
  maintenance.archiveRetry.nextAt = Math.max(now + 1000, maintenance.archiveRetry.nextAt);
}

/** Commit iff both bodies verified AND priorCursor matches the current cursor and range is cursor+1. */
export function commitArchivedRange(state: InquiryState, now: number): { committed: boolean } {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance || !maintenance.archivePending) return { committed: false };
  const pending = maintenance.archivePending;
  if (pending.phase !== "commit_cursor") return { committed: false };
  if (!pending.batchVerified || !pending.manifestVerified) return { committed: false };
  if (pending.priorCursor !== maintenance.archiveCursor) return { committed: false };
  if (pending.fromSeq !== maintenance.archiveCursor + 1) return { committed: false };
  if (pending.toSeq !== pending.nextCursor) return { committed: false };
  if (pending.nextCursor > pending.highWaterSeq) return { committed: false };
  // The manifest chain must be contiguous: a first segment has prior null and
  // a priorManifestKey equal to archiveLastManifestKey; followups must chain
  // the committed manifest key through priorManifestKey.
  if (pending.priorManifestKey !== maintenance.archiveLastManifestKey) return { committed: false };
  // Frozen bytes/keys/hashes must remain internally consistent.
  if (!pending.objectKey || !pending.batchSha256 || !pending.manifestKey || !pending.manifestContent || !pending.manifestSha256) return { committed: false };
  if (sha256Hex(pending.batchContent) !== pending.batchSha256) return { committed: false };
  if (sha256Hex(pending.manifestContent) !== pending.manifestSha256) return { committed: false };
  maintenance.archiveCursor = pending.nextCursor;
  maintenance.archiveLastManifestKey = pending.manifestKey;
  maintenance.archivePending = null;
  recordArchiveOutcome(state, now, "ok");
  // Schedule the next retention wake so retention actually runs after a
  // verified archive commit. Previously nextDueAt stayed null forever.
  maintenance.retention.nextDueAt = now + AUDIT_ARCHIVE.retentionWakeMs;
  // Clear quiet timer only when there is no further audit to export.
  if (maintenance.auditHighWaterSeq <= maintenance.archiveCursor) maintenance.quietSinceLastMutation = null;
  return { committed: true };
}

export interface RetentionDecision {
  prune: boolean;
  pruneThroughSeq: number;
  pruneCount: number;
  nextDueAt: number | null;
}

export function planRetention(state: InquiryState, now: number): RetentionDecision {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  const auditArr = state.audit;
  const prunedThrough = maintenance?.retention.prunedThroughSeq ?? null;

  // Block when ANY booking/callback is unresolved, archive is pending/operator-review/gap,
  // or the manifest chain has not yet covered the retained audit.
  const hasUnresolved = Object.values(state.operations).some((op: InquiryOperation) => op.state === "dispatching" || op.state === "pending");
  const hasUnresolvedCallback = Object.values(state.callbacks).some((cb: CallbackOperation) => !cb.result);
  const blockingMaintenance = !!maintenance?.archivePending || !!maintenance?.archiveOperatorReview || !!maintenance?.archiveGap;
  if (hasUnresolved || hasUnresolvedCallback || blockingMaintenance) {
    return { prune: false, pruneThroughSeq: prunedThrough ?? 0, pruneCount: 0, nextDueAt: nextRetentionWake(maintenance, now) };
  }

  const cursor = maintenance?.archiveCursor ?? 0;
  const lastManifest = maintenance?.archiveLastManifestKey ?? null;
  // Require a contiguous finite positive seq prefix AND finite valid timestamps
  // before computing any prune. Any invalid timestamp or gap blocks pruning so
  // we never prune an audit we cannot verify.
  let contiguousOk = true;
  let highWater = 0;
  for (let i = 0; i < auditArr.length; i++) {
    const ev = auditArr[i];
    const expected = i === 0 ? 1 : (auditArr[i - 1].seq + 1);
    if (!Number.isFinite(ev.seq) || ev.seq <= 0 || ev.seq !== expected || !Number.isFinite(ev.at) || ev.at < 0) {
      contiguousOk = false;
      break;
    }
    if (ev.seq > highWater) highWater = ev.seq;
  }
  if (!contiguousOk) {
    return { prune: false, pruneThroughSeq: prunedThrough ?? 0, pruneCount: 0, nextDueAt: nextRetentionWake(maintenance, now) };
  }
  // Require the verified manifest chain to cover the retained audit.
  if (cursor < highWater || (!lastManifest && highWater > 0)) {
    return { prune: false, pruneThroughSeq: prunedThrough ?? 0, pruneCount: 0, nextDueAt: nextRetentionWake(maintenance, now) };
  }

  // Walk the ACTUAL array and prune the contiguous finite older-than-7d prefix.
  // Keep at least AUDIT_ARCHIVE.minRetainedTail ACTUAL recent entries by counting
  // array index, not by subtracting seq numbers (which would miscount on the tail).
  const cutoffSec = Math.floor(now / 1000) - AUDIT_ARCHIVE.retentionAgeSec;
  const keepFromIndex = Math.max(0, auditArr.length - AUDIT_ARCHIVE.minRetainedTail);
  let pruneThroughSeq = prunedThrough ?? 0;
  for (let i = 0; i < keepFromIndex; i++) {
    const ev = auditArr[i];
    if (ev.seq <= pruneThroughSeq) continue;
    if (Number.isFinite(ev.at) && ev.at > cutoffSec) break;
    pruneThroughSeq = ev.seq;
  }
  // Count by walking the ACTUAL array, not by subtracting seq numbers.
  let pruneCount = 0;
  for (const ev of auditArr) if (ev.seq <= pruneThroughSeq && ev.seq > (prunedThrough ?? 0)) pruneCount += 1;
  if (pruneCount <= 0) {
    return { prune: false, pruneThroughSeq, pruneCount: 0, nextDueAt: nextRetentionWake(maintenance, now) };
  }
  return { prune: true, pruneThroughSeq, pruneCount, nextDueAt: now + AUDIT_ARCHIVE.retentionWakeMs };
}

function nextRetentionWake(maintenance: MaintenanceState | undefined, now: number): number | null {
  if (maintenance && maintenance.retention.nextDueAt !== null && Number.isFinite(maintenance.retention.nextDueAt) && maintenance.retention.nextDueAt > now) return maintenance.retention.nextDueAt;
  return now + AUDIT_ARCHIVE.retentionWakeMs;
}

/** Apply a prune decision. Bounded; preserves the recent tail and monotonic seq. Never mutates CRM/operations. */
export function applyPrune(state: InquiryState, decision: RetentionDecision, now: number): void {
  if (!decision.prune) return;
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance) return;
  const before = state.audit.length;
  state.audit = state.audit.filter((e: AuditEvent) => e.seq > decision.pruneThroughSeq);
  const removedBefore = before - state.audit.length;
  maintenance.retention.prunedThroughSeq = decision.pruneThroughSeq;
  maintenance.retention.highWaterSeq = maintenance.auditHighWaterSeq;
  maintenance.retention.prunedCount += removedBefore;
  maintenance.retention.nextDueAt = decision.nextDueAt;
}

/** Always compute the next audit seq as max(highWater, last.seq)+1, so pruning never resets it. */
export function nextAuditSeq(state: InquiryState): number {
  const last = state.audit.at(-1)?.seq ?? 0;
  const stored = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance?.auditHighWaterSeq ?? 0;
  return Math.max(last, stored) + 1;
}

/** Allowlisted maintenance projection. Never bytes/hash/objectKey/raw text. */
export function projectMaintenance(state: InquiryState, callbackCount: { pending: number; completed: number; operatorReview: number }): MaintenanceView {
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  const ar = maintenance?.archiveRetry;
  const pending = maintenance?.archivePending ?? null;
  // Runtime-allowlist phase/failure strings so malformed stored text yields
  // idle/internal rather than leaking arbitrary text in the projection.
  const rawPhase = pending ? pending.phase : "idle";
  const phase: SafePhase = (typeof rawPhase === "string" && ARCHIVE_PHASE_NAMES.has(rawPhase)) ? (rawPhase as SafePhase) : "idle";
  const rawFailure = ar?.lastFailure;
  const failure: SafeFailure | undefined = (typeof rawFailure === "string" && ARCHIVE_FAILURE_NAMES.has(rawFailure)) ? (rawFailure as SafeFailure) : undefined;
  // Normalize ALL projected numeric/bool/gap fields so a malformed stored
  // status object (poisoned string/object/float in a numeric slot, truthy
  // non-boolean, or gap with invalid seqs) cannot leak arbitrary values.
  const terminal = ar?.terminal === true;
  const rawNextAt = safeNonNegInt(ar?.nextAt);
  const nextAt = ar && !terminal && rawNextAt !== null && rawNextAt > 0 ? rawNextAt : null;
  return {
    archive: {
      enabled: Boolean(maintenance),
      cursor: safeNonNegInt(maintenance?.archiveCursor) ?? 0,
      highWaterSeq: safeNonNegInt(maintenance?.auditHighWaterSeq) ?? 0,
      hasPending: Boolean(pending),
      phase,
      attempts: safeNonNegInt(ar?.totalAttempts) ?? 0,
      terminal,
      operatorReview: maintenance?.archiveOperatorReview === true,
      lastManifestCommitted: Boolean(maintenance?.archiveLastManifestKey),
      lastFailure: failure,
      gap: safeGap(maintenance?.archiveGap),
      nextAt,
    },
    retention: {
      available: Boolean(maintenance),
      prunedThroughSeq: safeNonNegInt(maintenance?.retention?.prunedThroughSeq),
      highWaterSeq: safeNonNegInt(maintenance?.retention?.highWaterSeq),
      prunedCount: safeNonNegInt(maintenance?.retention?.prunedCount) ?? 0,
      nextDueAt: safeNonNegInt(maintenance?.retention?.nextDueAt),
    },
    callbacks: {
      autoRecovery: true,
      pending: safeNonNegInt(callbackCount.pending) ?? 0,
      completed: safeNonNegInt(callbackCount.completed) ?? 0,
      operatorReview: safeNonNegInt(callbackCount.operatorReview) ?? 0,
    },
  };
}

/** Schedule a quiet-period export on a successful ordinary mutation. Never removes a pending batch. */
export function scheduleQuietExport(state: InquiryState, now: number): void {
  const auditArr = state.audit;
  const highWater = auditArr.length ? auditArr[auditArr.length - 1].seq : 0;
  const maintenance = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (!maintenance) {
    const fresh = newMaintenance(now);
    fresh.auditHighWaterSeq = highWater;
    (state as InquiryState & { maintenance?: MaintenanceState }).maintenance = fresh;
    return;
  }
  // Track the high water on EVERY ordinary mutation, including while a pending
  // batch is in flight. planArchive consults this so a followup batch covers
  // mutations that arrived after the in-flight batch was planned.
  maintenance.auditHighWaterSeq = Math.max(maintenance.auditHighWaterSeq, highWater);
  // Always reset the quiet timer on an ordinary mutation, including while a batch is pending.
  maintenance.quietSinceLastMutation = now;
  if (!maintenance.archivePending) {
    // Reset retry only when there is no in-flight job: a fresh archive will plan with new attempts.
    if (maintenance.archiveRetry.lastClassification === "completed") maintenance.archiveRetry.lastClassification = "unresolved";
  }
}

export interface MaintenanceDue {
  kind: "booking_recovery" | "callback_recovery" | "archive" | "retention";
  nextAt: number;
  id?: string;
  terminal: boolean;
}

export const DUE_RANK: Record<MaintenanceDue["kind"], number> = { booking_recovery: 0, callback_recovery: 1, archive: 2, retention: 3 };

/** Compute the eligible wake times across all job kinds; recovery before archive/retention ties. */
export function planAlarmWake(state: InquiryState, now: number): MaintenanceDue | null {
  const due: MaintenanceDue[] = [];
  for (const [id, op] of Object.entries(state.operations)) {
    if (op.recovery && !op.recovery.terminal && (op.state === "dispatching" || op.state === "pending")) due.push({ kind: "booking_recovery", nextAt: op.recovery.nextAt, id, terminal: false });
  }
  for (const [id, cb] of Object.entries(state.callbacks)) {
    if (cb.recovery && !cb.recovery.terminal && !cb.result) due.push({ kind: "callback_recovery", nextAt: cb.recovery.nextAt, id, terminal: false });
  }
  const m = (state as InquiryState & { maintenance?: MaintenanceState }).maintenance;
  if (m) {
    if (m.archivePending && !m.archiveRetry.terminal && m.archiveRetry.nextAt > 0) {
      due.push({ kind: "archive", nextAt: m.archiveRetry.nextAt, terminal: false });
    } else if (!m.archivePending && !m.archiveOperatorReview && !m.archiveGap && m.quietSinceLastMutation !== null) {
      due.push({ kind: "archive", nextAt: m.quietSinceLastMutation + AUDIT_ARCHIVE.quietPeriodMs, terminal: false });
    }
    if (m.retention.nextDueAt !== null && Number.isFinite(m.retention.nextDueAt) && m.retention.nextDueAt > 0) {
      due.push({ kind: "retention", nextAt: m.retention.nextDueAt, terminal: false });
    }
  }
  const eligible = due.filter(d => Number.isFinite(d.nextAt));
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => a.nextAt - b.nextAt || DUE_RANK[a.kind] - DUE_RANK[b.kind] || (a.id ?? "").localeCompare(b.id ?? ""));
  return eligible[0] ?? null;
}
