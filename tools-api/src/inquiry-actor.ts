import { StatefulActor, type AlarmInfo } from "@telnyx/edge-runtime";
import { createHash, randomUUID } from "node:crypto";
import { CRM_BASE_URL } from "../../shared/platform";
import {
  RECOVERY, RecoveryLookupError, prepareRecovery, beginAttempt, markOperatorReview,
  settleReceipt, settleCallbackReceipt, armCallback, markCallbackOperatorReview, CALLBACK_RECOVERY,
} from "../../shared/booking-recovery";
import {
  AUDIT_ARCHIVE, planArchive, recordArchiveOutcome, recordArchiveAttemptOutcome, beginArchiveAttempt, advanceArchivePhase, commitArchivedRange,
  buildManifest, planRetention, applyPrune, scheduleQuietExport, projectMaintenance,
  planAlarmWake, markBatchVerified, nextAuditSeq, newMaintenance, type MaintenanceView,
} from "../../shared/audit-maintenance";
import type { AuditEvent, CallBinding, InquiryStatus, McpCredentialPayload } from "../../shared/types";
import { DomainError } from "../../shared/domain/contracts";
import { applyAction, assertScope, audit, newInquiry, type ActionResult, type InquiryState, type CallbackOperation, type InquiryOperation, type MaintenanceFixture } from "../../shared/inquiry-state";

/** Canonical inquiry id shape for Phase 7 hosted fixture inquiries. Full-match only. */
const FIXTURE_IID_RE = /^i_phase7test_[a-f0-9]{24}$/;

/**
 * Optional Telnyx object storage bucket binding. When present, the actor can
 * archive sanitized audit batches; when absent, archive work surfaces as
 * a fixed missing_binding failure (never as successful archive).
 */
export interface InquiryActorEnv {
  SECRETS?: { get(handle: string): Promise<string> };
  AUDIT_ARCHIVE?: {
    put(key: string, body: string, options?: { httpMetadata?: { contentType?: string; cacheControl?: string } }): Promise<unknown>;
    get(key: string): Promise<{ body: ReadableStream; bodyUsed: boolean; text(): Promise<string> } | { body?: undefined } | null>;
  };
}

export type { MaintenanceView };

/** Fixed per loaded worker process, not per request or actor instance. */
const runtimeBootMarker: string = randomUUID();

/** Safe fixture status: no hash/objectKey/contact/callbinding. Only bounded fields. */
export interface MaintenanceFixtureStatus {
  runtimeBootMarker: string;
  heldUntil: number;
  seeded: boolean;
  loseNextBatchAck: boolean;
  archiveCursor: number;
  attempts: number;
  phase: string;
  retainedAuditCount: number;
  firstSeq: number | null;
  lastSeq: number | null;
}

/** One durable call owner. Every successful turn writes one independent JSON value tree. */
export class InquiryActor extends StatefulActor<InquiryActorEnv> {
  /** One read proves storage access without legacy migration reads or caller data. */
  async probe(): Promise<{ available: true }> {
    await this.ctx.storage.get("inquiry_v2");
    return { available: true };
  }
  /** Allowlisted maintenance status projection. No bytes, hashes, contacts or SDK errors. */
  async getMaintenanceStatus(): Promise<MaintenanceView> {
    const s = await this._read();
    const cbs = Object.values(s.callbacks);
    return projectMaintenance(s, {
      pending: cbs.filter((cb: CallbackOperation) => !cb.result).length,
      completed: cbs.filter((cb: CallbackOperation) => cb.result).length,
      operatorReview: cbs.filter((cb: CallbackOperation) => cb.recovery?.lastClassification === "operator_review").length,
    });
  }
  /**
   * Scoped operator request. Only "export" or "prune" accepted. Never advances an
   * arbitrary cursor, accepts object keys/URLs, raw state or a fixture reset.
   */
  async requestMaintenance(action: string): Promise<{ accepted: boolean; reason: string }> {
    const s = await this._read();
    if (action !== "export" && action !== "prune") return { accepted: false, reason: "invalid_action" };
    const now = Date.now();
    if (action === "export") {
      if (s.maintenance?.archivePending) return { accepted: false, reason: "archive_in_progress" };
      if (s.maintenance?.archiveOperatorReview) return { accepted: false, reason: "operator_review" };
      if (s.maintenance?.archiveGap) return { accepted: false, reason: "gap" };
      // Force the quiet window to be considered elapsed so the next alarm turn re-plans.
      scheduleQuietExport(s, now);
      if (s.maintenance) s.maintenance.quietSinceLastMutation = Math.min(s.maintenance.quietSinceLastMutation ?? now, now - AUDIT_ARCHIVE.quietPeriodMs - 1);
      const planned = planArchive(s, s.inquiryId || "", now);
      if (planned.phase === "idle") return { accepted: false, reason: "nothing_to_archive" };
      if (s.maintenance) s.maintenance.archiveRetry.nextAt = Math.max(now + 1000, s.maintenance.archiveRetry.nextAt);
      await this._persistAndRearm(s, now);
      return { accepted: true, reason: "scheduled" };
    }
    const decision = planRetention(s, now);
    if (!decision.prune) return { accepted: false, reason: "not_eligible" };
    applyPrune(s, decision, now);
    await this._persistAndRearm(s, now);
    return { accepted: true, reason: "pruned" };
  }
  /** Safe fixture status. No hash/objectKey/contact/callbinding. Rejects nonfixtures. */
  async getMaintenanceFixtureStatus(): Promise<MaintenanceFixtureStatus> {
    const s = await this._read();
    this._assertFixture(s);
    const f = s.maintenanceFixture;
    const m = s.maintenance;
    const audit = s.audit;
    return {
      runtimeBootMarker,
      heldUntil: f?.holdUntil ?? 0,
      seeded: f?.seeded ?? false,
      loseNextBatchAck: f?.loseNextBatchAck ?? false,
      archiveCursor: m?.archiveCursor ?? 0,
      attempts: m?.archiveRetry.totalAttempts ?? 0,
      phase: m?.archivePending?.phase ?? "idle",
      retainedAuditCount: audit.length,
      firstSeq: audit.length ? audit[0]!.seq : null,
      lastSeq: audit.length ? audit[audit.length - 1]!.seq : null,
    };
  }
  /**
   * Common fixture eligibility: initialized, canonical IID, binding.callControlId
   * prefix-exact equals "phase7fixture-"+iid, and the durable first audit source
   * is tools-api:admin (set by the admin initialize route). Throws a fixed
   * "fixture_not_authorized" error otherwise so a signed actual caller can never
   * qualify. Does not mutate state.
   */
  private _assertFixture(s: InquiryState): void {
    if (!s.initialized || !s.binding) throw new Error("fixture_not_authorized");
    const iid = s.inquiryId;
    // Full-match the canonical Phase 7 fixture inquiry id shape.
    if (!FIXTURE_IID_RE.test(iid)) throw new Error("fixture_not_authorized");
    // Bindings from the admin initialize route carry callControlId === "phase7fixture-"+iid.
    if (s.binding.callControlId !== "phase7fixture-" + iid) throw new Error("fixture_not_authorized");
    // After a legitimate retention prune, the original tools-api:admin initialize
    // event may have been removed from the audit array. A durable authorized
    // marker survives on maintenanceFixture, so trust it in that case. Otherwise
    // require the first audit event to be the admin initialize event.
    if (s.maintenanceFixture?.authorized === true) return;
    if (s.audit.length < 1 || s.audit[0]!.source !== "tools-api:admin" || s.audit[0]!.purpose !== "initialize") throw new Error("fixture_not_authorized");
  }
  /**
   * Compact protected synthetic-only fixture hooks for hosted lifecycle
   * verification. Only admin-created fixture inquiries qualify. Guard ALL
   * actions via _assertFixture: initialized binding, canonical IID,
   * binding.callControlId, first audit source. No signed actual caller can
   * qualify. Nonfixture throws fixed error. No rawstate/keys/timestamps/
   * cursors/delays/contacts.
   */
  async exerciseMaintenanceFixture(action: string): Promise<{ accepted: boolean; reason: string; callbackOperationId?: string }> {
    const s = await this._read();
    this._assertFixture(s);
    const iid = s.inquiryId;
    const now = Date.now();
    const isNewFixture = s.audit.length === 1 && s.audit[0]!.purpose === "initialize" && Object.keys(s.operations).length === 0 && Object.keys(s.callbacks).length === 0 && !s.proposal && !s.requirements;
    switch (action) {
      case "hold": {
        if (!isNewFixture) return { accepted: false, reason: "not_fresh" };
        // Refuse ANY existing fixture marker so a resumed/expired hold cannot be
        // extended or reset. Only a truly fresh inquiry may set a hold.
        if (s.maintenanceFixture) return { accepted: false, reason: "already_held" };
        s.maintenanceFixture = { holdUntil: now + 600_000, seeded: false, loseNextBatchAck: false, authorized: true };
        await this._persistAndRearm(s, now);
        return { accepted: true, reason: "held" };
      }
      case "resume": {
        if (!s.maintenanceFixture) return { accepted: false, reason: "no_hold" };
        // Clear the hold and persist/rearm ONLY. No external calls or attempts.
        s.maintenanceFixture.holdUntil = 0;
        await this._persistAndRearm(s, now);
        return { accepted: true, reason: "resumed" };
      }
      case "seed_retention": {
        // Only a fresh, never-seeded fixture may be seeded (no reset/second seed).
        if (!isNewFixture || s.maintenanceFixture?.seeded) return { accepted: false, reason: "not_eligible" };
        // Preserve the existing initialize event source/purpose but backdate it
        // to 8 days ago so retention sees it as aged. Then APPEND 44 fixed
        // synthetic tool-access events seq 2..45. Keep cursor 0 and
        // archiveLastManifestKey null: the REAL normal alarm turn must write and
        // verify the actual batch + manifest before the cursor moves to 45.
        const oldSec = Math.floor((now - 8 * 24 * 60 * 60 * 1000) / 1000);
        const initEvent = s.audit[0]!;
        initEvent.at = oldSec;
        s.audit = [initEvent];
        for (let i = 2; i <= 45; i++) {
          s.audit.push({ seq: i, at: oldSec, source: "mcp:test_fixture", purpose: "tool-access", outcome: "ok", detail: "Synthetic phase seven retention fixture event " + i });
        }
        s.maintenance = newMaintenance(now);
        s.maintenance.auditHighWaterSeq = 45;
        // archiveCursor stays 0; archiveLastManifestKey stays null until the
        // real archive state machine verifies a manifest for this range.
        // Quiet timer is past the quiet window so the next alarm turn plans.
        s.maintenance.quietSinceLastMutation = now - AUDIT_ARCHIVE.quietPeriodMs - 1;
        s.maintenanceFixture = { holdUntil: 0, seeded: true, loseNextBatchAck: false, authorized: true };
        await this._persistAndRearm(s, now);
        return { accepted: true, reason: "seeded" };
      }
      case "lose_archive_ack": {
        if (!isNewFixture) return { accepted: false, reason: "not_fresh" };
        // Arm the flag. The next put_batch turn captures it (authorized fixture
        // only), clears it before the pre-I/O checkpoint, persists, then awaits
        // a never-resolving promise AFTER the real bucket.put commits so the 4s
        // storage deadline returns put_uncertain while the bytes are stored.
        s.maintenanceFixture = { holdUntil: 0, seeded: false, loseNextBatchAck: true, authorized: true };
        await this._persistAndRearm(s, now);
        return { accepted: true, reason: "armed" };
      }
      case "seed_callback": {
        if (!isNewFixture) return { accepted: false, reason: "not_fresh" };
        const data = applyAction(s, "callback_claim", { contact: { name: "Synthetic Phase Seven", phone: "+12025550123" }, reason: "Synthetic phase seven recovery verification" }, new Date().toISOString()) as { id?: string };
        const cbid = data?.id;
        if (cbid && s.callbacks[cbid] && !s.callbacks[cbid].recovery) armCallback(s, cbid, now);
        scheduleQuietExport(s, now);
        s.maintenanceFixture = { holdUntil: 0, seeded: false, loseNextBatchAck: false, authorized: true };
        await this._persistAndRearm(s, now);
        return { accepted: true, reason: "seeded", callbackOperationId: cbid };
      }
      case "wake_retention": {
        // Only after a real verified archive commit and no pending/gap/review.
        if (!s.maintenanceFixture?.seeded || !s.maintenance) return { accepted: false, reason: "not_seeded" };
        if (s.maintenance.archiveCursor < s.maintenance.auditHighWaterSeq) return { accepted: false, reason: "archive_incomplete" };
        if (s.maintenance.archivePending) return { accepted: false, reason: "archive_incomplete" };
        if (s.maintenance.archiveGap) return { accepted: false, reason: "gap" };
        if (s.maintenance.archiveOperatorReview) return { accepted: false, reason: "operator_review" };
        if (!s.maintenance.archiveLastManifestKey) return { accepted: false, reason: "no_manifest" };
        s.maintenance.retention.nextDueAt = now + 1000;
        await this._persistAndRearm(s, now);
        return { accepted: true, reason: "scheduled" };
      }
      case "duplicate": {
        // Inject a real duplicate alarm delivery only when no job is due within
        // the next 5 seconds. Performs no I/O: the alarm turn itself sees an
        // early/already-persisted state and rearms without external work.
        const due = planAlarmWake(s, now);
        if (due && due.nextAt <= now + 5000) return { accepted: false, reason: "work_due" };
        await this.alarm({ retryCount: 1, isRetry: true });
        await this.alarm({ retryCount: 1, isRetry: true });
        return { accepted: true, reason: "injected" };
      }
      default:
        return { accepted: false, reason: "invalid_action" };
    }
  }
  private async _read(): Promise<InquiryState> {
    const current = await this.ctx.storage.get<InquiryState>("inquiry_v2");
    if (current) return current;
    // Non-destructive migration of Phase 0 state, including genuine call evidence.
    const binding = (await this.ctx.storage.get<CallBinding>("binding")) ?? null;
    return newInquiry({ binding, initialized: binding !== null, inquiryId: binding?.inquiryId ?? "", accessCount: (await this.ctx.storage.get<number>("accessCount")) ?? 0, lastToolAt: (await this.ctx.storage.get<number>("lastToolAt")) ?? null, lastToolName: (await this.ctx.storage.get<string>("lastToolName")) ?? null, audit: (await this.ctx.storage.get<AuditEvent[]>("audit")) ?? [] });
  }
  private async _write(state: InquiryState): Promise<void> {
    // SDK codec rejects repeated object references, not just recursive cycles.
    await this.ctx.storage.put("inquiry_v2", JSON.parse(JSON.stringify(state)));
  }
  /**
   * Compute the eligible wake across all job kinds, setAlarm BEFORE state write when
   * work exists, write terminal state BEFORE deleteAlarm when none exists. Idempotent
   * against duplicate early deliveries: an early alarm turn does zero external work.
   * Initial alarm implementation: OpenCode/Telnyx. Audit/archive and callback
   * recovery added and corrected by OpenCode; reviewed by Codex.
   */
  private async _persistAndRearm(state: InquiryState, now = Date.now()): Promise<void> {
    prepareRecovery(state, now);
    const due = planAlarmWake(state, now);
    // Honor an authorized fixture hold: when set, the eligible wake must remain
    // at or after holdUntil. An alarm before the hold must persist/rearm with
    // ZERO external calls/attempts so the original pending operation ships
    // once the hold expires or is resumed.
    const holdUntil = state.maintenanceFixture?.authorized && state.maintenanceFixture.holdUntil > now ? state.maintenanceFixture.holdUntil : 0;
    if (due) {
      // Arm BEFORE persisting a claim: a failed schedule cannot return a dispatchable claim.
      const when = Math.max(now + 1000, due.nextAt);
      await this.ctx.storage.setAlarm(holdUntil > 0 ? Math.max(when, holdUntil) : when);
    } else {
      // No further work. Terminal state must be durable before the alarm is cleared.
      await this._write(state);
      if (holdUntil > 0) {
        // Held fixture with no other work: arm for hold expiry so resume runs.
        await this.ctx.storage.setAlarm(holdUntil);
        return;
      }
      if (Object.values(state.operations).some(op => op.recovery) || Object.values(state.callbacks).some(cb => cb.recovery) || (state.maintenance && (state.maintenance.archivePending || state.maintenance.retention.nextDueAt !== null))) {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    await this._write(state);
  }
  private async _crmGetOperation(id: string): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new RecoveryLookupError("deadline")); }, RECOVERY.fetchDeadlineMs); });
    try {
      return await Promise.race([deadline, (async () => {
        let key = process.env.CRM_SERVICE_TOKEN;
        if (!key && this.env.SECRETS) {
          try { key = await this.env.SECRETS.get("RECOVERY_CRM_TOKEN"); }
          catch { throw new RecoveryLookupError("missing_credentials"); }
        }
        if (!key || typeof key !== "string") throw new RecoveryLookupError("missing_credentials");
        if (controller.signal.aborted) throw new RecoveryLookupError("deadline");
        const response = await fetch(CRM_BASE_URL + "/operations/" + encodeURIComponent(id), { method: "GET", headers: { authorization: "Bearer " + key }, signal: controller.signal });
        if (!response.ok) throw new RecoveryLookupError(response.status === 404 ? "not_found" : "upstream_http");
        try { return await response.json(); } catch { throw new RecoveryLookupError(controller.signal.aborted ? "deadline" : "malformed_receipt"); }
      })()]);
    } finally { clearTimeout(timer); }
  }
  override async alarm(_info: AlarmInfo): Promise<void> {
    const now = Date.now();
    let state = await this._read();
    if (!state.initialized) { await this._persistAndRearm(state, now); return; }
    // Honor an authorized fixture hold: an alarm before holdUntil must persist
    // and rearm with ZERO external calls/attempts so the original pending
    // operation ships after resume or expiry.
    if (state.maintenanceFixture?.authorized && state.maintenanceFixture.holdUntil > now) {
      await this._persistAndRearm(state, now);
      return;
    }
    prepareRecovery(state, now);
    const due = planAlarmWake(state, now);
    if (!due || due.nextAt > now) { await this._persistAndRearm(state, now); return; }
    if (due.kind === "booking_recovery" || due.kind === "callback_recovery") {
      await this._runRecoveryTurn(state, due.id!, now, due.kind === "booking_recovery" ? "booking" : "callback");
      return;
    }
    if (due.kind === "archive") {
      // Plan/re-plan archive before any external op. If still idle, re-arm.
      const planned = planArchive(state, state.inquiryId || "", now);
      if (state.maintenance?.archivePending) {
        await this._runArchiveTurn(state, now);
        return;
      }
      // No pending archive after planning; idle re-arm.
      void planned;
      await this._persistAndRearm(state, now);
      return;
    }
    // Retention prune window. No external operation here (only a local, bounded mutation).
    if (due.kind === "retention") {
      const decision = planRetention(state, now);
      if (decision.prune) {
        applyPrune(state, decision, now);
        // Persist pruned audit BEFORE issuing any further alarm. No archive-progress audit
        // entry is written (would self-generate into the next exported audit).
        await this._persistAndRearm(state, now);
        return;
      }
      // Not eligible. Loop the retention wake so the next eligibility check fires later.
      if (state.maintenance) state.maintenance.retention.nextDueAt = now + AUDIT_ARCHIVE.retentionWakeMs;
      await this._persistAndRearm(state, now);
      return;
    }
    await this._persistAndRearm(state, now);
  }
  /** Booking or callback receipt lookup, exactly one bounded CRM GET per turn. */
  private async _runRecoveryTurn(state: InquiryState, id: string, now: number, kind: "booking" | "callback"): Promise<void> {
    // Consume one attempt AND checkpoint the future wake BEFORE the external I/O.
    beginAttempt(state, id, now);
    await this._persistAndRearm(state, now);
    try {
      const raw = await this._crmGetOperation(id);
      const settled = kind === "booking" ? settleReceipt(state, id, raw, Date.now()) : settleCallbackReceipt(state, id, raw, Date.now());
      state = settled;
      try { audit(state, "policy:recovery", "recovery-settled", kind === "booking" ? "Recovered original canonical receipt by automatic lookup; no booking was issued" : "Recovered original callback acknowledgment by automatic lookup; no callback was sent", { operationId: id }); } catch { /* clone already includes mandatory audit */ }
    } catch (error) {
      const reason = error instanceof RecoveryLookupError ? error.classification : "upstream_http";
      const op = state.operations[id];
      const cb = state.callbacks[id];
      if (op && op.recovery) {
        op.recovery.lastClassification = reason; op.recovery.lastFailure = reason;
        if (op.recovery.attempts >= RECOVERY.maxAttempts || Date.now() - op.recovery.firstAt >= RECOVERY.maxAgeMs) markOperatorReview(state, id, Date.now());
      } else if (cb && cb.recovery) {
        cb.recovery.lastClassification = reason; cb.recovery.lastFailure = reason;
        if (cb.recovery.attempts >= cb.recovery.maxAttempts || Date.now() - cb.recovery.firstAt >= CALLBACK_RECOVERY.maxAgeMs) markCallbackOperatorReview(state, id, Date.now());
      }
      try { audit(state, "policy:recovery", "recovery-retry", "Receipt lookup unresolved; bounded retry scheduled", { operationId: id }); } catch { /* recovery metadata still exposes operator review if audit is full */ }
    }
    // A recovery settle/retry audit is a quiet-period mutation. Schedule a quiet
    // export before the final persist so a late recovery retry when the prior
    // archive already completed (quietSinceLastMutation null) still exports
    // without requiring another caller command.
    scheduleQuietExport(state, Date.now());
    await this._persistAndRearm(state);
  }
  /**
   * One external archive op per alarm turn. Each phase:
   *   put_batch -> verify_batch -> put_manifest -> verify_manifest -> commit_cursor.
   * Crash-before-send leaves GET not-found, safely returning to the SAME PUT.
   * Upload committed but ack lost: GET verifies the bytes.
   * GET+body+hash all under ONE deadline; no abort-controller cancellation claims.
   * A late SDK PUT may still finish; identical immutable keys make it harmless.
   * No self-generating archive-progress audit events emitted into the exported audit.
   */
  private async _runArchiveTurn(state: InquiryState, now: number): Promise<void> {
    const bucket = this.env.AUDIT_ARCHIVE;
    const m = state.maintenance!;
    const pending = m.archivePending;
    if (!pending) { await this._persistAndRearm(state, now); return; }
    if (!bucket) {
      // missing_binding consumes exactly one bounded attempt before any I/O.
      recordArchiveOutcome(state, now, "missing_binding");
      await this._persistAndRearm(state, now);
      return;
    }
    try {
    // Each phase performs AT MOST one external operation. A durable attempt and
    // future nextAt are consumed BEFORE any I/O, and that pre-I/O state is
    // persisted; a crash before send leaves a bounded wake into the SAME PUT.
    switch (pending.phase) {
      case "put_batch": {
        // Capture the fixture lose_archive_ack flag BEFORE the pre-I/O checkpoint
        // and clear it from persisted state. Only an authorized fixture may
        // inject this fault; ordinary callers never see it.
        const fixture = state.maintenanceFixture;
        const injectLostAck = !!fixture?.authorized && !!fixture?.loseNextBatchAck;
        if (injectLostAck && fixture) fixture.loseNextBatchAck = false;
        // Consume the attempt AND persist BEFORE the external op. A null/failed/
        // timed-out PUT is uncertain: we checkpoint verify_batch before the
        // PUT so a crash-after-send is GET-verified on the next turn, reusing
        // the SAME frozen key/body and preserving the nextAt fixed by
        // beginArchiveAttempt. The attempt is consumed exactly once before I/O.
        if (!beginArchiveAttempt(state, now)) { await this._persistAndRearm(state, now); return; }
        // Advance to verify_batch BEFORE the PUT so a committed upload whose
        // acknowledgment is lost is verified after a restart. The frozen
        // objectKey/batchContent/batchSha256 are reused on the verify turn.
        advanceArchivePhase(state, now, "verify_batch");
        try { await this._persistAndRearm(state, now); }
        catch {
          // Storage write failure before I/O must yield zero external operations.
          await this._persistAndRearm(state, now); return;
        }
        try {
          // Await the REAL bucket.put so the object bytes are committed. When the
          // fixture lost-ack injection is active, AFTER the real put commits we
          // await a never-resolving promise inside the SAME _withDeadline so the
          // 4s storage deadline rejects with put_uncertain. The late put promise
          // already resolved before the stall, so no state is mutated by it.
          await this._withDeadline(async () => {
            await bucket.put(pending.objectKey, pending.batchContent, { httpMetadata: { contentType: "application/json", cacheControl: "no-store" } });
            if (injectLostAck) {
              // Explicit injected timeout AFTER the real object commit. The stall
              // never resolves; the deadline returns put_uncertain. The stored
              // bytes are GET-verified on the next alarm turn.
              await new Promise<void>(() => {});
            }
          });
        } catch {
          // Uncertain PUT: verify_batch phase stays on the SAME key/body; the
          // next turn will GET-verify whether the upload landed. The attempt
          // was already consumed by beginArchiveAttempt before the I/O, so do
          // not double-consume here. Keep lastFailure/lastClassification fixed.
          recordArchiveAttemptOutcome(state, Date.now(), "put_uncertain");
        }
        await this._persistAndRearm(state);
        break;
      }
      case "verify_batch": {
        if (!beginArchiveAttempt(state, now)) { await this._persistAndRearm(state, now); return; }
        try { await this._persistAndRearm(state, now); }
        catch { await this._persistAndRearm(state, now); return; }
        try {
          const verified = await this._verifyObject(bucket, pending.objectKey, pending.batchSha256);
          if (verified === "not_found") {
            // GET-not-found: change phase back to put_batch so the SAME PUT is
            // retried with the frozen key/body. A bounded backoff re-arms it.
            pending.phase = "put_batch";
            recordArchiveAttemptOutcome(state, Date.now(), "verify_not_found");
          } else if (verified === "mismatch") {
            // Mismatched bytes/hash are an integrity fault; operator review.
            recordArchiveOutcome(state, Date.now(), "verify_mismatch");
          } else {
            markBatchVerified(state, Date.now());
            advanceArchivePhase(state, Date.now(), "put_manifest");
          }
        } catch {
          recordArchiveAttemptOutcome(state, Date.now(), "deadline");
        }
        await this._persistAndRearm(state);
        break;
      }
      case "put_manifest": {
        // Freeze manifest bytes ONCE (idempotent: buildManifest returns existing
        // frozen bytes), capture key/body, advance phase=verify_manifest, consume
        // the attempt and persist BEFORE the PUT. A crashed/uncertain PUT keeps
        // the SAME manifestKey/manifestContent for the next attempt.
        const built = buildManifest(state, state.inquiryId, now);
        if (!built) {
          // Already frozen from a prior attempt; reuse the frozen fields.
        }
        if (!beginArchiveAttempt(state, now)) { await this._persistAndRearm(state, now); return; }
        // Advance to verify_manifest BEFORE the PUT so a crash-after-send leaves
        // the actor looking up the immutable manifestKey on the next turn.
        advanceArchivePhase(state, now, "verify_manifest");
        try { await this._persistAndRearm(state, now); }
        catch { await this._persistAndRearm(state, now); return; }
        try {
          await this._withDeadline(() => bucket.put(pending.manifestKey, pending.manifestContent, { httpMetadata: { contentType: "application/json", cacheControl: "no-store" } }));
        } catch {
          // Uncertain manifest PUT: keep verify_manifest phase and frozen bytes;
          // record failure WITHOUT double-consuming an attempt.
          recordArchiveAttemptOutcome(state, Date.now(), "manifest_put_uncertain");
        }
        await this._persistAndRearm(state);
        break;
      }
      case "verify_manifest": {
        if (!beginArchiveAttempt(state, now)) { await this._persistAndRearm(state, now); return; }
        try { await this._persistAndRearm(state, now); }
        catch { await this._persistAndRearm(state, now); return; }
        try {
          const verified = await this._verifyObject(bucket, pending.manifestKey, pending.manifestSha256);
          if (verified === "not_found") {
            // GET-not-found: change phase back to put_manifest so the SAME PUT is
            // retried with the frozen manifest bytes.
            pending.phase = "put_manifest";
            recordArchiveAttemptOutcome(state, Date.now(), "manifest_verify_not_found");
          } else if (verified === "mismatch") {
            recordArchiveOutcome(state, Date.now(), "manifest_verify_mismatch");
          } else {
            advanceArchivePhase(state, Date.now(), "commit_cursor");
          }
        } catch {
          recordArchiveAttemptOutcome(state, Date.now(), "deadline");
        }
        await this._persistAndRearm(state);
        break;
      }
      case "commit_cursor": {
        // Commit iff both bodies verified AND priorCursor still equals the
        // current cursor AND the range starts at cursor+1. Persist cursor/
        // manifest BEFORE discarding the pending task. No external op here.
        try { await this._persistAndRearm(state, now); }
        catch { await this._persistAndRearm(state, now); return; }
        const committed = commitArchivedRange(state, Date.now());
        if (!committed.committed) recordArchiveOutcome(state, Date.now(), "commit_invalid");
        await this._persistAndRearm(state);
        break;
      }
      default: {
        // Unknown phase: safety re-arm. No external op.
        await this._persistAndRearm(state, now);
      }
    }
    } catch {
      // Defensive: any unexpected error becomes a bounded retry, not a thrown alarm.
      recordArchiveOutcome(state, Date.now(), "internal");
      await this._persistAndRearm(state);
    }
  }
  private async _withDeadline<T>(op: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("deadline")), AUDIT_ARCHIVE.storageDeadlineMs); });
    try { return await Promise.race([deadline, op()]); }
    finally { if (timer) clearTimeout(timer); }
  }
  private async _verifyObject(bucket: NonNullable<InquiryActorEnv["AUDIT_ARCHIVE"]>, key: string, expectedSha: string): Promise<"ok" | "not_found" | "mismatch"> {
    // GET + body + hash verification under ONE deadline. bucket.get has no abort signal:
    // a stalled body can still hang after the deadline rejects, but the alarm turn has
    // already returned; the late result is ignored.
    const work = (async () => {
      const obj = await bucket.get(key);
      if (!obj || !("body" in obj) || !obj.body) {
        // Metadata-only or not-found: not verified content.
        return (obj === null ? "not_found" : "not_found") as "not_found";
      }
      const text = await (obj as { text(): Promise<string> }).text();
      const sha = _sha256Hex(text);
      return sha === expectedSha ? ("ok" as const) : ("mismatch" as const);
    })();
    try { return await this._withDeadline(() => work); }
    catch { throw new Error("deadline"); }
  }
  async initialize(binding: CallBinding, source: string) {
    const state = await this._read();
    if (state.binding) {
      if (state.binding.callControlId !== binding.callControlId || state.binding.assistantId !== binding.assistantId || state.binding.agentTarget !== binding.agentTarget) throw new Error("Call binding mismatch");
      return { inquiryId: state.inquiryId, alreadyInitialized: true, accessCount: state.accessCount };
    }
    state.binding = binding; state.initialized = true; state.inquiryId = binding.inquiryId;
    audit(state, source, "initialize", "Trusted call binding recorded");
    scheduleQuietExport(state, Date.now());
    await this._persistAndRearm(state);
    return { inquiryId: state.inquiryId, alreadyInitialized: false, accessCount: 0 };
  }
  async recordToolAccess(tool: string, at: number, credential?: McpCredentialPayload) {
    const state = await this._read();
    if (!state.initialized) throw new Error("Inquiry not initialized");
    if (credential) assertScope(state, credential);
    state.accessCount++; state.lastToolAt = at; state.lastToolName = tool;
    audit(state, "mcp:" + tool, "tool-access", "Authenticated tool access recorded");
    scheduleQuietExport(state, Date.now());
    await this._persistAndRearm(state); return { accessCount: state.accessCount, lastToolAt: at };
  }
  async execute(credential: McpCredentialPayload, action: string, input: unknown): Promise<ActionResult> {
    const state = await this._read();
    try {
      assertScope(state, credential);
      const data = applyAction(state, action, input, new Date().toISOString());
      // Arm callback recovery when a new callback claim was persisted.
      if (action === "callback_claim") {
        const cbid = (data as { id?: string } | null)?.id;
        if (cbid) {
          const cb = state.callbacks[cbid];
          if (cb && !cb.recovery) armCallback(state, cbid, Date.now());
        }
      }
      scheduleQuietExport(state, Date.now());
      await this._persistAndRearm(state); return { status: "ok", data };
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      // Denial audit is stored against unchanged state, never partially applied input.
      if (e.code !== "unauthorized") {
        const unchanged = await this._read();
        try { audit(unchanged, "policy:" + action, "policy-rejected", e.code, { outcome: "rejected" }); await this._write(unchanged); } catch { /* Original denial remains fail-closed if audit storage is unavailable. */ }
      }
      return { status: "rejected", code: e.code, message: e.message };
    }
  }
  async getStatus(): Promise<InquiryStatus> {
    const s = await this._read();
    return { inquiryId: s.inquiryId, initialized: s.initialized, binding: s.binding, accessCount: s.accessCount, lastToolAt: s.lastToolAt, lastToolName: s.lastToolName, audit: s.audit };
  }
  async getAudit(): Promise<AuditEvent[]> { return (await this._read()).audit; }
  async getDomain(): Promise<InquiryState> { return this._read(); }
}

function _sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

// Compute the next audit seq through the audit-maintenance helper so pruning never resets it.
export { nextAuditSeq };
