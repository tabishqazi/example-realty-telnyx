import { afterEach, describe, expect, it, vi } from "vitest";
import { DemoCRMActor } from "../demo-crm-api/src/demo-crm-actor";
import type { ActorContext } from "../demo-crm-api/node_modules/@telnyx/edge-runtime/dist/context";
import { bookingHash } from "../shared/domain/crm";
afterEach(() => vi.useRealTimers());

function memoryActor() {
  const values = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => values.has(key) ? JSON.parse(JSON.stringify(values.get(key))) : undefined,
    put: async (key: string, value: unknown) => { values.set(key, JSON.parse(JSON.stringify(value))); },
  };
  const actor = new DemoCRMActor({ id: "unit_agency", storage } as unknown as ActorContext, {});
  return { actor, values, storage };
}
describe("CRM actor persistence boundary (local storage stub, not hosted serialization)", () => {
  it("rolls the calendar on a later read while preserving a previously committed visit and its occupied slot", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-01T03:00:00Z"));
    const { actor, storage } = memoryActor(); await actor.seed("Fixture");
    const initial = await actor.snapshot(), slot = initial.slots.find(s => s.available)!, property = initial.properties[0]!;
    const request = { operationId: "rolling_op", proposalId: "rolling_pr", proposalVersion: 1, propertyId: property.id, propertyVersion: property.version, slotId: slot.id, slotVersion: slot.version, contact: { name: "Synthetic", phone: "+12025550123" } };
    const input = { ...request, requestHash: bookingHash(request) }, receipt = await actor.book(input);
    const old = await actor.snapshot();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const reactivated = new DemoCRMActor({ id: "unit_agency", storage } as unknown as ActorContext, {});
    const expanded = await reactivated.snapshot();
    expect(expanded.slots.length).toBeGreaterThan(old.slots.length);
    expect(expanded.slots.find(s => s.id === slot.id)).toEqual(old.slots.find(s => s.id === slot.id));
    expect(expanded.slots.find(s => s.id === slot.id)?.available).toBe(false);
    expect(expanded.visits).toEqual(old.visits); expect(expanded.operations).toEqual(old.operations);
    expect(await reactivated.book(input)).toEqual(receipt);
    const extensions = expanded.audit.filter(event => event.action === "extend_calendar").length;
    expect((await reactivated.snapshot()).audit.filter(event => event.action === "extend_calendar")).toHaveLength(extensions);
  });
  it("keeps receipt, audit and allocation in the same stored snapshot across reactivation", async () => {
    const { actor, values, storage } = memoryActor();
    await actor.seed("Fixture");
    const snapshot = await actor.snapshot(), slot = snapshot.slots.find(s => s.available)!, property = snapshot.properties[0]!;
    const request = { operationId: "actor_op", proposalId: "actor_pr", proposalVersion: 1, propertyId: property.id, propertyVersion: property.version, slotId: slot.id, slotVersion: slot.version, contact: { name: "Synthetic", phone: "+12025550123" } };
    const input = { ...request, requestHash: bookingHash(request) }, result = await actor.book(input);
    expect(result.status).toBe("confirmed");
    const reactivated = new DemoCRMActor({ id: "unit_agency", storage } as unknown as ActorContext, {});
    expect(await reactivated.book(input)).toEqual(result);
    expect((await reactivated.snapshot()).visits).toHaveLength(1);
    expect((values.get("crm_v1") as { audit: { action: string }[] }).audit.filter(a => a.action === "create_visit")).toHaveLength(1);
    expect(await reactivated.reset()).toMatchObject({ status: "rejected", code: "conflict" });
    const changed = { ...request, propertyId: snapshot.properties[1]!.id };
    expect(await reactivated.book({ ...changed, requestHash: bookingHash(changed) })).toMatchObject({ status: "rejected", code: "conflict" });
  });
});
