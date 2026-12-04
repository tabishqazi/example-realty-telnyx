import { createHash } from "node:crypto";
import { DomainError, integer, onlyKeys, parseContact, record, text, utcDate, type BookingRequest, type BookingResult, type Callback, type Property, type Slot, type Visit } from "./contracts";
import { seedCatalog, seedSlots } from "./catalog";
export interface CrmAudit { seq: number; at: string; action: string; recordIds: string[]; fields: string[]; operationId: string | null; outcome: string }
interface StoredOperation { kind: "booking" | "callback"; hash: string; result: BookingResult | { status: "ok"; callback: Callback } }
export interface CrmState { schema: 1; epoch: string; properties: Property[]; slots: Slot[]; visits: Visit[]; callbacks: Callback[]; operations: Record<string, StoredOperation>; audit: CrmAudit[] }
export const MAX_MUTATIONS = 200;
export const CALENDAR_HORIZON = { businessDays: 30, maxSlots: 1000 } as const;
/** Add future inventory without rewriting an existing slot or receipt. */
export function extendCalendar(previous: CrmState, now: string): { state: CrmState; added: number } {
  const existing = new Set(previous.slots.map(slot => slot.id));
  const missing = seedSlots(now, CALENDAR_HORIZON.businessDays).filter(slot => !existing.has(slot.id)
    && !previous.slots.some(old => old.advisorId === slot.advisorId && old.startAt < slot.endAt && old.endAt > slot.startAt));
  if (!missing.length) return { state: previous, added: 0 };
  if (previous.slots.length + missing.length > CALENDAR_HORIZON.maxSlots) throw new DomainError("dependency_failure", "Calendar capacity reached; operator review required");
  const state = structuredClone(previous);
  state.slots.push(...missing);
  appendCrmAudit(state, "extend_calendar", missing.map(slot => slot.id), ["startAt", "endAt", "available", "advisorId"], "ok", now);
  return { state, added: missing.length };
}
export function newCrmState(now: string): CrmState { return { schema: 1, epoch: utcDate(now), properties: seedCatalog(now), slots: seedSlots(now), visits: [], callbacks: [], operations: {}, audit: [] }; }
export function bookingHash(request: Omit<BookingRequest, "requestHash">): string {
  return createHash("sha256").update(JSON.stringify({ operationId: request.operationId, proposalId: request.proposalId, proposalVersion: request.proposalVersion, propertyId: request.propertyId, propertyVersion: request.propertyVersion, slotId: request.slotId, slotVersion: request.slotVersion, contact: parseContact(request.contact) })).digest("hex");
}
export function parseBookingRequest(value: unknown): BookingRequest {
  const o = record(value); onlyKeys(o, ["operationId", "requestHash", "proposalId", "proposalVersion", "propertyId", "propertyVersion", "slotId", "slotVersion", "contact"]);
  const request: BookingRequest = { operationId: text(o.operationId, "operationId"), requestHash: text(o.requestHash, "requestHash", 64), proposalId: text(o.proposalId, "proposalId"), proposalVersion: integer(o.proposalVersion, "proposalVersion", 1), propertyId: text(o.propertyId, "propertyId"), propertyVersion: integer(o.propertyVersion, "propertyVersion", 1), slotId: text(o.slotId, "slotId"), slotVersion: integer(o.slotVersion, "slotVersion", 1), contact: parseContact(o.contact) };
  if (!/^[a-f0-9]{64}$/.test(request.requestHash) || bookingHash(request) !== request.requestHash) throw new DomainError("invalid_input", "Booking request hash mismatch");
  return request;
}
export function appendCrmAudit(state: CrmState, action: string, ids: string[], fields: string[], outcome: string, now: string, operationId: string | null = null): void {
  if (state.audit.length >= 2000) throw new DomainError("dependency_failure", "Demo audit capacity reached; operator review required");
  state.audit.push({ seq: state.audit.length + 1, at: utcDate(now), action, recordIds: ids, fields, operationId, outcome });
}
function capacity(state: CrmState): void {
  if (Object.keys(state.operations).length >= MAX_MUTATIONS) throw new DomainError("dependency_failure", "Demo operation capacity reached; operator review required");
}
/** The actor persists this entire transition in one write, including capacity, receipt and audit. */
export function bookVisit(previous: CrmState, raw: unknown, now: string): { state: CrmState; result: BookingResult } {
  const request = parseBookingRequest(raw), timestamp = utcDate(now), existing = previous.operations[request.operationId];
  if (existing) {
    if (existing.kind !== "booking" || existing.hash !== request.requestHash) throw new DomainError("conflict", "Operation ID already has different content");
    return { state: previous, result: structuredClone(existing.result) as BookingResult };
  }
  capacity(previous);
  const state = structuredClone(previous), property = state.properties.find(p => p.id === request.propertyId), slot = state.slots.find(s => s.id === request.slotId);
  let result: BookingResult;
  if (!property || !slot) result = { status: "rejected", code: "invalid_input", message: "Property or slot does not exist" };
  else if (!slot.available || state.visits.some(v => v.slotId === slot.id || (v.advisorId === slot.advisorId && state.slots.some(s => s.id === v.slotId && s.startAt < slot.endAt && s.endAt > slot.startAt))) || Date.parse(slot.startAt) <= Date.parse(timestamp)) result = { status: "rejected", code: "slot_unavailable", message: "That advisor time is unavailable; choose another slot" };
  else if (property.version !== request.propertyVersion || slot.version !== request.slotVersion) result = { status: "rejected", code: "stale_proposal", message: "Facts changed; prepare and confirm a fresh proposal" };
  else {
    const visit: Visit = { id: "visit_" + createHash("sha256").update(request.operationId).digest("hex").slice(0, 24), operationId: request.operationId, propertyId: property.id, slotId: slot.id, advisorId: slot.advisorId, contact: request.contact, createdAt: timestamp };
    slot.available = false; slot.version++; slot.updatedAt = timestamp;
    state.visits.push(visit); result = { status: "confirmed", visit };
  }
  // The platform codec rejects shared object references, even without a cycle.
  // Receipt and visits must be independent JSON value trees within one atomic snapshot.
  state.operations[request.operationId] = { kind: "booking", hash: request.requestHash, result: structuredClone(result) };
  appendCrmAudit(state, "create_visit", [request.propertyId, request.slotId], ["availability", "visit", "operation_receipt"], result.status, timestamp, request.operationId);
  return { state, result };
}
export function createCallback(previous: CrmState, operationId: string, contactValue: unknown, reasonValue: unknown, now: string, relatedVisitId: string | null = null): { state: CrmState; result: { status: "ok"; callback: Callback } } {
  const id = text(operationId, "operationId"), contact = parseContact(contactValue), reason = text(reasonValue, "reason", 400), createdAt = utcDate(now);
  if (relatedVisitId !== null && !previous.visits.some(v => v.id === relatedVisitId)) throw new DomainError("invalid_input", "Related visit not found");
  const hash = createHash("sha256").update(JSON.stringify({ id, contact, reason, relatedVisitId })).digest("hex"), existing = previous.operations[id];
  if (existing) {
    const legacyHash = createHash("sha256").update(JSON.stringify({ id, contact, reason })).digest("hex");
    const legacyCompatible = existing.kind === "callback" && relatedVisitId === null && "callback" in existing.result && existing.result.callback.relatedVisitId === undefined && existing.hash === legacyHash;
    if (existing.kind !== "callback" || (existing.hash !== hash && !legacyCompatible)) throw new DomainError("conflict", "Operation ID already has different content");
    return { state: previous, result: structuredClone(existing.result) as { status: "ok"; callback: Callback } };
  }
  capacity(previous);
  const state = structuredClone(previous), callback: Callback = { id: "cb_" + createHash("sha256").update(id).digest("hex").slice(0, 24), operationId: id, contact, reason, createdAt, relatedVisitId };
  const result = { status: "ok" as const, callback };
  state.callbacks.push(callback); state.operations[id] = { kind: "callback", hash, result: structuredClone(result) };
  appendCrmAudit(state, "create_callback", [callback.id], ["callback", "operation_receipt"], "ok", createdAt, id);
  return { state, result };
}
