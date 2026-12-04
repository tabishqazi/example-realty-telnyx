// Initial Phase 7 policy: Telnyx/OpenCode. Correctness fixes and simplification: Codex.
// Lookup only. No alarm may POST or replace an immutable booking operation.
import { createHash } from "node:crypto";
import { applyAction, type CallbackOperation, type CallbackRecovery, type InquiryState, type RecoveryMeta, type RecoveryFailure } from "./inquiry-state";
import { parseContact, record } from "./domain/contracts";
export type { RecoveryMeta, RecoveryFailure, CallbackRecovery } from "./inquiry-state";
export const RECOVERY = { firstAfterMs: 15_000, maxAttempts: 5, maxAgeMs: 15 * 60_000, baseBackoffMs: 15_000, fetchDeadlineMs: 2_000 } as const;
export const CALLBACK_RECOVERY = { firstAfterMs: 15_000, maxAttempts: 5, maxAgeMs: 15 * 60_000, baseBackoffMs: 15_000, fetchDeadlineMs: 2_000 } as const;
export class RecoveryLookupError extends Error {
  constructor(readonly classification: RecoveryFailure) { super(classification); }
}
export function armOperation(state: InquiryState, id: string, now: number): RecoveryMeta {
  const op = state.operations[id]!;
  if (op.recovery) return op.recovery;
  const claim = state.audit.find(e => e.operationId === id && e.purpose === "dispatch-claim");
  const firstAt = claim && Number.isFinite(claim.at) ? Math.min(now, claim.at * 1000) : now;
  return op.recovery = { firstAt, nextAt: now + RECOVERY.firstAfterMs, attempts: 0, lastClassification: "unresolved", terminal: false };
}
export function armCallback(state: InquiryState, id: string, now: number): CallbackRecovery {
  const cb = state.callbacks[id]!;
  if (cb.recovery) return cb.recovery;
  const claim = state.audit.find(e => e.operationId === id && e.purpose === "callback-claim");
  // firstAt may remain historical (for max-age accounting) but the first wake
  // is scheduled relative to the arm instant, not the historical claim time.
  const firstAt = claim && Number.isFinite(claim.at) ? Math.min(now, claim.at * 1000) : now;
  return cb.recovery = { firstAt, nextAt: now + CALLBACK_RECOVERY.firstAfterMs, attempts: 0, maxAttempts: CALLBACK_RECOVERY.maxAttempts, lastClassification: "unresolved", terminal: false };
}
export function markCallbackOperatorReview(state: InquiryState, id: string, now: number): void {
  const meta = armCallback(state, id, now);
  meta.terminal = true; meta.nextAt = now; meta.lastClassification = "operator_review";
}
export function markOperatorReview(state: InquiryState, id: string, now: number): void {
  const meta = armOperation(state, id, now);
  meta.terminal = true; meta.nextAt = now; meta.lastClassification = "operator_review";
}
export function prepareRecovery(state: InquiryState, now: number): void {
  for (const [id, op] of Object.entries(state.operations)) {
    if (op.state === "confirmed" || op.state === "rejected") {
      if (op.recovery) { op.recovery.terminal = true; op.recovery.lastClassification = "completed"; }
      continue;
    }
    const meta = armOperation(state, id, now);
    if (meta.terminal) continue;
    if (![meta.firstAt, meta.nextAt, meta.attempts].every(Number.isFinite) || meta.attempts >= RECOVERY.maxAttempts || now - meta.firstAt >= RECOVERY.maxAgeMs) markOperatorReview(state, id, now);
  }
  for (const [id, cb] of Object.entries(state.callbacks)) {
    if (cb.result) {
      if (cb.recovery) { cb.recovery.terminal = true; cb.recovery.lastClassification = "completed"; }
      continue;
    }
    const meta = armCallback(state, id, now);
    if (meta.terminal) continue;
    if (![meta.firstAt, meta.nextAt, meta.attempts].every(Number.isFinite) || meta.attempts >= meta.maxAttempts || now - meta.firstAt >= CALLBACK_RECOVERY.maxAgeMs) markCallbackOperatorReview(state, id, now);
  }
}
export function earliestDue(state: InquiryState): { id: string; nextAt: number } | null {
  const booking = Object.entries(state.operations).filter(([, op]) => (op.state === "dispatching" || op.state === "pending") && op.recovery && !op.recovery.terminal).map(([id, op]) => ({ id, nextAt: op.recovery!.nextAt, kind: 0 as const }));
  const callback = Object.entries(state.callbacks).filter(([, cb]) => !cb.result && cb.recovery && !cb.recovery.terminal).map(([id, cb]) => ({ id, nextAt: cb.recovery!.nextAt, kind: 1 as const }));
  const due = [...booking, ...callback];
  due.sort((a, b) => a.nextAt - b.nextAt || a.kind - b.kind || a.id.localeCompare(b.id));
  return due[0] ? { id: due[0].id, nextAt: due[0].nextAt } : null;
}
export function beginAttempt(state: InquiryState, id: string, now: number): void {
  const op = state.operations[id];
  if (op && op.recovery && !(op.state === "confirmed" || op.state === "rejected")) {
    op.recovery.attempts++;
    op.recovery.nextAt = Math.min(now + RECOVERY.baseBackoffMs * 2 ** (op.recovery.attempts - 1), op.recovery.firstAt + RECOVERY.maxAgeMs);
    return;
  }
  const cb = state.callbacks[id];
  if (cb && cb.recovery && !cb.result) {
    cb.recovery.attempts++;
    cb.recovery.nextAt = Math.min(now + CALLBACK_RECOVERY.baseBackoffMs * 2 ** (cb.recovery.attempts - 1), cb.recovery.firstAt + CALLBACK_RECOVERY.maxAgeMs);
  }
}
/** Settle a CLONE: applyAction mutates before auditing and an audit failure must not leak partial confirmation. */
export function settleReceipt(state: InquiryState, id: string, raw: unknown, now: number): InquiryState {
  const stored = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  const result = stored?.result as Record<string, unknown> | undefined;
  if (stored?.kind !== "booking" || stored.hash !== state.operations[id]!.request.requestHash || !result || !["confirmed", "rejected"].includes(String(result.status))) throw new RecoveryLookupError("malformed_receipt");
  if (state.audit.length >= 500) throw new RecoveryLookupError("audit_unavailable");
  const copy = JSON.parse(JSON.stringify(state)) as InquiryState;
  try { applyAction(copy, "settle", { operationId: id, result }, new Date(now).toISOString()); }
  catch { throw new RecoveryLookupError("malformed_receipt"); }
  copy.operations[id]!.recovery!.terminal = true;
  copy.operations[id]!.recovery!.lastClassification = "completed";
  return copy;
}

/**
 * Validate and settle a callback receipt using the existing CRM hash formula.
 * Hash formula (existing CRM): SHA256(JSON.stringify({id,contact,reason,relatedVisitId})).
 * Legacy null-link receipts may use SHA256(JSON.stringify({id,contact,reason})) ONLY
 * when op.relatedVisitId===null AND the returned callback.relatedVisitId===undefined;
 * an explicit returned null/non-null is NOT legacy and must use the full hash.
 */
export function settleCallbackReceipt(state: InquiryState, id: string, raw: unknown, now: number): InquiryState {
  const stored = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  const result = stored?.result as Record<string, unknown> | undefined;
  if (stored?.kind !== "callback" || !result || result.status !== "ok") throw new RecoveryLookupError("malformed_receipt");
  const operation = state.callbacks[id] ?? null;
  if (!operation) throw new RecoveryLookupError("malformed_receipt");
  // Wrap parse errors so the recovery path never surfaces raw parser text.
  let callback;
  try { callback = record(result.callback); }
  catch { throw new RecoveryLookupError("malformed_receipt"); }
  let parsedContact;
  try { parsedContact = parseContact(callback.contact); }
  catch { throw new RecoveryLookupError("malformed_receipt"); }
  const expectedHash = createHash("sha256").update(JSON.stringify({ id, contact: operation.contact, reason: operation.reason, relatedVisitId: operation.relatedVisitId })).digest("hex");
  const legacyHash = createHash("sha256").update(JSON.stringify({ id, contact: operation.contact, reason: operation.reason })).digest("hex");
  // Strict legacy compatibility: legacy hash accepted ONLY when op stored null
  // AND the returned relatedVisitId is structurally absent (undefined), never
  // an explicit null or a non-null value the inquiry did not request.
  const legacyCompatible = operation.relatedVisitId === null && callback.relatedVisitId === undefined;
  if (stored.hash !== expectedHash && !(legacyCompatible && stored.hash === legacyHash)) throw new RecoveryLookupError("malformed_receipt");
  if (callback.operationId !== id || callback.reason !== operation.reason || JSON.stringify(parsedContact) !== JSON.stringify(operation.contact)) throw new RecoveryLookupError("malformed_receipt");
  // Receipt id is a bounded safe identifier (same surface as operation ids).
  if (typeof callback.id !== "string" || !callback.id || callback.id.length > 128 || !/^[A-Za-z0-9_-]{1,128}$/.test(callback.id)) throw new RecoveryLookupError("malformed_receipt");
  // createdAt must be finite and a valid parseable date.
  if (typeof callback.createdAt !== "string" || !callback.createdAt || !Number.isFinite(Date.parse(callback.createdAt))) throw new RecoveryLookupError("malformed_receipt");
  if ((callback.relatedVisitId ?? null) !== operation.relatedVisitId) {
    // Request is immutable; a changed relatedVisitId is always rejected.
    throw new RecoveryLookupError("malformed_receipt");
  }
  if (state.audit.length >= 500) throw new RecoveryLookupError("audit_unavailable");
  const copy = JSON.parse(JSON.stringify(state)) as InquiryState;
  try { applyAction(copy, "callback_settle", { operationId: id, result }, new Date(now).toISOString()); }
  catch { throw new RecoveryLookupError("malformed_receipt"); }
  if (copy.callbacks[id]?.recovery) {
    copy.callbacks[id]!.recovery!.terminal = true;
    copy.callbacks[id]!.recovery!.lastClassification = "completed";
  }
  return copy;
}
