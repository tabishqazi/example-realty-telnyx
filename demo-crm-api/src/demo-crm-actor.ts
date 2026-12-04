import { StatefulActor } from "@telnyx/edge-runtime";
import { DomainError, parseRequirements, text } from "../../shared/domain/contracts";
import { searchProperties, selectSlots, nextAvailableDate, localDate } from "../../shared/domain/catalog";
import { appendCrmAudit, bookVisit, createCallback, extendCalendar, newCrmState, type CrmState } from "../../shared/domain/crm";

/** One serialized owner for the agency. Each mutation writes one complete snapshot. */
export class DemoCRMActor extends StatefulActor {
  private async _load(): Promise<CrmState> {
    const state = await this.ctx.storage.get<CrmState>("crm_v1");
    if (!state) throw new DomainError("dependency_failure", "Agency must be seeded by an operator");
    return state;
  }
  private async _calendar(now: string): Promise<CrmState> {
    const previous = await this._load(), extension = extendCalendar(previous, now);
    if (extension.added) await this.ctx.storage.put("crm_v1", extension.state);
    return extension.state;
  }
  async seed(agencyName: string): Promise<{ agencyName: string; alreadySeeded: boolean; visits: number }> {
    const existing = await this.ctx.storage.get<string>("agency");
    if (!(await this.ctx.storage.get<CrmState>("crm_v1"))) await this.ctx.storage.put("crm_v1", newCrmState(new Date().toISOString()));
    if (!existing) { await this.ctx.storage.put("agency", text(agencyName, "agencyName")); await this.ctx.storage.put("visits", 0); }
    const status = await this.getStatus();
    return { agencyName: existing ?? agencyName, alreadySeeded: Boolean(existing), visits: status.visits };
  }
  async getStatus() {
    const state = await this.ctx.storage.get<CrmState>("crm_v1");
    return { agency: (await this.ctx.storage.get<string>("agency")) ?? null, visits: ((await this.ctx.storage.get<number>("visits")) ?? 0) + (state?.visits.length ?? 0), canonicalVisits: state?.visits.length ?? 0, callbacks: state?.callbacks.length ?? 0, epoch: state?.epoch ?? null };
  }
  async search(requirements: unknown) {
    const state = await this._load(), result = searchProperties(state.properties, parseRequirements(requirements));
    appendCrmAudit(state, "search_properties", state.properties.map(p => p.id), ["priceMinor", "bedrooms", "locality", "possession", "amenities"], result.totalMatches ? "ok" : "no_match", new Date().toISOString());
    await this.ctx.storage.put("crm_v1", state); return result;
  }
  async property(id: string) {
    const state = await this._load(), result = state.properties.find(p => p.id === id) ?? null;
    appendCrmAudit(state, "get_property", [id], result ? Object.keys(result) : [], result ? "ok" : "not_found", new Date().toISOString());
    await this.ctx.storage.put("crm_v1", state); return result;
  }
  async availability(date: string, period: "any" | "morning" | "afternoon", includeNext = false) {
    const now = new Date().toISOString(), state = await this._calendar(now), result = selectSlots(state.slots, date, period, now);
    const next = includeNext && !result.length ? nextAvailableDate(state.slots, date, period, now) : null;
    const records = next ? state.slots.filter(slot => slot.available && localDate(slot.startAt) === next).map(slot => slot.id) : result.map(slot => slot.id);
    appendCrmAudit(state, "get_slots", records, ["startAt", "endAt", "version", "available", "advisorId", ...(includeNext ? ["nextAvailableDate"] : [])], "ok", now);
    await this.ctx.storage.put("crm_v1", state);
    return includeNext ? { slots: result, nextAvailableDate: next } : result;
  }
  async slot(id: string) {
    const state = await this._load(), result = state.slots.find(s => s.id === id) ?? null;
    appendCrmAudit(state, "get_slot", [id], ["startAt", "endAt", "version", "available", "advisorId"], result ? "ok" : "not_found", new Date().toISOString());
    await this.ctx.storage.put("crm_v1", state); return result;
  }
  async book(request: unknown) {
    try {
      const previous = await this._load(), { state, result } = bookVisit(previous, request, new Date().toISOString());
      if (state !== previous) await this.ctx.storage.put("crm_v1", state);
      return result;
    } catch (e) {
      // Custom Error prototypes and fields do not survive the RPC boundary reliably.
      if (e instanceof DomainError) return { status: "rejected" as const, code: e.code, message: e.message };
      throw e;
    }
  }
  async operation(id: string) {
    const state = await this._load(), result = state.operations[text(id, "operationId")] ?? null;
    appendCrmAudit(state, "get_operation", [id], ["kind", "result"], result ? "ok" : "not_found", new Date().toISOString(), id);
    await this.ctx.storage.put("crm_v1", state); return result;
  }
  async callback(id: string, contact: unknown, reason: unknown, relatedVisitId: string | null = null) {
    try {
      const previous = await this._load(), { state, result } = createCallback(previous, id, contact, reason, new Date().toISOString(), relatedVisitId);
      if (state !== previous) await this.ctx.storage.put("crm_v1", state);
      return result;
    } catch (e) {
      if (e instanceof DomainError) return { status: "rejected" as const, code: e.code, message: e.message };
      throw e;
    }
  }
  async snapshot() {
    const state = await this._calendar(new Date().toISOString());
    appendCrmAudit(state, "reviewer_snapshot", [], ["properties", "slots", "visits", "callbacks", "audit"], "ok", new Date().toISOString());
    await this.ctx.storage.put("crm_v1", state); return state;
  }
  async reset() {
    await this._load();
    // An earlier request could still be in flight. Never erase receipts or release capacity.
    return { status: "rejected", code: "conflict", message: "In-place reset is disabled. Use a new isolated fixture agency; existing receipts must survive." };
  }
}
