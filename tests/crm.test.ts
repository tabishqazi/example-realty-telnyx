import { describe, expect, it } from "vitest";
import { bookingHash, bookVisit, createCallback, newCrmState, extendCalendar, CALENDAR_HORIZON } from "../shared/domain/crm";
import { localDate, nextAvailableDate } from "../shared/domain/catalog";
import type { BookingRequest } from "../shared/domain/contracts";
import { encode } from "../demo-crm-api/node_modules/@telnyx/edge-runtime/dist/codec";
const NOW = "2026-12-01T03:00:00.000Z";
function request(id = "op_first", propertyId = "p_whitefield_2"): BookingRequest {
  const r = { operationId: id, proposalId: "pr_1", proposalVersion: 1, propertyId, propertyVersion: 1, slotId: "s_2026-12-01_10", slotVersion: 1, contact: { name: "Demo", phone: "+919876543210" } };
  return { ...r, requestHash: bookingHash(r) };
}
describe("authoritative CRM transitions", () => {
  it("adds thirty future business days without reopening occupied slots or changing receipts", () => {
    const booked = bookVisit(newCrmState(NOW), request(), NOW).state;
    const later = "2026-12-04T12:00:00Z", extension = extendCalendar(booked, later);
    expect(extension.added).toBeGreaterThan(0);
    const oldIds = new Set(booked.slots.map(slot => slot.id));
    expect(extension.state.slots.filter(slot => oldIds.has(slot.id))).toEqual(booked.slots);
    expect(extension.state.visits).toEqual(booked.visits); expect(extension.state.operations).toEqual(booked.operations);
    expect(extension.state.callbacks).toEqual(booked.callbacks); expect(extension.state.properties).toEqual(booked.properties);
    const future = extension.state.slots.filter(slot => Date.parse(slot.startAt) > Date.parse(later));
    expect(new Set(future.map(slot => localDate(slot.startAt))).size).toBe(CALENDAR_HORIZON.businessDays);
    expect(future.every(slot => ![0, 6].includes(new Date(slot.startAt).getUTCDay()))).toBe(true);
    expect(() => encode(extension.state)).not.toThrow();
    expect(extendCalendar(extension.state, later)).toEqual({ state: extension.state, added: 0 });
  });
  it("suggests a later actual date respecting the requested period and does not reserve it", () => {
    const state = extendCalendar(newCrmState(NOW), NOW).state, before = structuredClone(state.slots);
    expect(nextAvailableDate(state.slots, "2026-12-05", "afternoon", NOW)).toBe("2026-12-07");
    expect(nextAvailableDate(state.slots, "2027-03-01", "morning", NOW)).toBeNull();
    expect(state.slots).toEqual(before);
  });
  it("refuses calendar growth beyond its bound without modifying the previous state", () => {
    const state = newCrmState(NOW), template = state.slots[0]!;
    state.slots = Array.from({ length: CALENDAR_HORIZON.maxSlots }, (_, i) => ({ ...template, id: "historical_" + i }));
    const before = structuredClone(state);
    expect(() => extendCalendar(state, NOW)).toThrow("Calendar capacity reached"); expect(state).toEqual(before);
  });
  it("does not add an overlapping opening when a preserved slot has a different identifier", () => {
    const state = newCrmState(NOW), original = state.slots.find(slot => slot.id === "s_2026-12-01_10")!;
    state.slots = [{ ...original, id: "preserved_legacy_slot", available: false, version: 7 }];
    const result = extendCalendar(state, NOW).state;
    expect(result.slots).not.toContainEqual(expect.objectContaining({ id: original.id }));
    expect(result.slots.find(slot => slot.id === "preserved_legacy_slot")).toEqual(state.slots[0]);
  });
  it("persists independent value trees accepted by the actual Telnyx storage codec", () => {
    const r = request(), booked = bookVisit(newCrmState(NOW), r, NOW);
    expect(() => encode(booked.state)).not.toThrow();
    const callback = createCallback(booked.state, "callback_codec", r.contact, "Need advice", NOW);
    expect(() => encode(callback.state)).not.toThrow();
    const alias = { id: "same_object" };
    expect(() => encode({ visit: alias, receipt: alias })).toThrow("circular reference");
  });
  it("atomically allocates capacity with visit, stable receipt and mutation audit", () => {
    const before = newCrmState(NOW), r = request(), { state, result } = bookVisit(before, r, NOW);
    expect(before.visits).toHaveLength(0); expect(result.status).toBe("confirmed"); expect(state.visits).toHaveLength(1);
    expect(state.slots.find(s => s.id === r.slotId)).toMatchObject({ available: false, version: 2 });
    expect(state.operations[r.operationId]?.result).toEqual(result);
    expect(state.audit).toEqual([expect.objectContaining({ action: "create_visit", operationId: r.operationId, outcome: "confirmed" })]);
    expect(JSON.stringify(state.audit)).not.toContain(r.contact.phone);
  });
  it("retries the original receipt after a lost response without another visit or audit", () => {
    const r = request(), first = bookVisit(newCrmState(NOW), r, NOW);
    const retry = bookVisit(JSON.parse(JSON.stringify(first.state)), r, "2026-12-01T03:01:00Z");
    expect(retry.result).toEqual(first.result); expect(retry.state.visits).toHaveLength(1); expect(retry.state.audit).toHaveLength(1);
  });
  it("refuses changed content under an existing operation ID even with a recomputed hash", () => {
    const r = request(), first = bookVisit(newCrmState(NOW), r, NOW), changed = { ...r, propertyId: "p_whitefield_3" };
    changed.requestHash = bookingHash(changed);
    expect(() => bookVisit(first.state, changed, NOW)).toThrow("different content");
    expect(first.state.visits).toHaveLength(1);
  });
  it("has one winner across two properties sharing an advisor slot", () => {
    const first = bookVisit(newCrmState(NOW), request(), NOW);
    const second = bookVisit(first.state, request("op_second", "p_whitefield_3"), NOW);
    expect(second.result).toMatchObject({ status: "rejected", code: "slot_unavailable" }); expect(second.state.visits).toHaveLength(1);
    expect(bookVisit(second.state, request("op_second", "p_whitefield_3"), NOW).result).toEqual(second.result);
  });
  it("rejects stale source versions and past slots without allocating capacity", () => {
    const r = request(); r.propertyVersion = 2; r.requestHash = bookingHash(r);
    const stale = bookVisit(newCrmState(NOW), r, NOW);
    expect(stale.result).toMatchObject({ status: "rejected", code: "stale_proposal" }); expect(stale.state.visits).toHaveLength(0);
    const past = bookVisit(newCrmState(NOW), request(), "2026-12-01T05:00:00Z");
    expect(past.result).toMatchObject({ status: "rejected", code: "slot_unavailable" });
  });
  it("detects hash tampering and invalid input before mutating", () => {
    const r = request(), state = newCrmState(NOW);
    expect(() => bookVisit(state, { ...r, contact: { ...r.contact, phone: "+919876543211" } }, NOW)).toThrow("hash mismatch");
    expect(() => bookVisit(state, { ...r, slotVersion: 0 }, NOW)).toThrow();
    expect(state.visits).toHaveLength(0); expect(state.audit).toHaveLength(0);
  });
  it("deduplicates callbacks and rejects cross-kind operation ID reuse", () => {
    const r = request(), first = createCallback(newCrmState(NOW), "cb_op", r.contact, "Need advice", NOW);
    const retry = createCallback(first.state, "cb_op", r.contact, "Need advice", NOW);
    expect(retry.result).toEqual(first.result); expect(retry.state.callbacks).toHaveLength(1);
    expect(() => createCallback(first.state, "cb_op", r.contact, "Different reason", NOW)).toThrow();
    const conflicting = { ...r, operationId: "cb_op" }; conflicting.requestHash = bookingHash(conflicting);
    expect(() => bookVisit(first.state, conflicting, NOW)).toThrow("different content");
  });
  it("links a post-booking callback to a real visit and rejects nonexistent links", () => {
    const r = request(), booked = bookVisit(newCrmState(NOW), r, NOW);
    if (booked.result.status !== "confirmed") throw new Error("fixture must book");
    const visitId = booked.result.visit.id;
    const saved = createCallback(booked.state, "linked_cb", r.contact, "Change request", NOW, visitId);
    expect(saved.result.callback.relatedVisitId).toBe(visitId);
    expect(() => createCallback(booked.state, "invalid_cb", r.contact, "Change request", NOW, "missing")).toThrow("not found");
    expect(() => createCallback(saved.state, "linked_cb", r.contact, "Change request", NOW, null)).toThrow("different content");
  });
});
