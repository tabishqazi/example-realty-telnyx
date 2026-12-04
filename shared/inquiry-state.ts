import { createHash, randomUUID } from "node:crypto";
import type { AuditEvent, CallBinding, InquiryStatus, McpCredentialPayload } from "./types";
import { ASSISTANT_ID, MCP_AUDIENCE } from "./platform";
import { DomainError, parseContact, parseProperty, parseRequirements, parseSlot, parseToolInput, record, text, type BookingRequest, type BookingResult, type Callback, type Contact, type InquiryStage, type Property, type Proposal, type Slot, type VersionedRequirements } from "./domain/contracts";
import { unmetConstraints, selectSlots } from "./domain/catalog";
import { assertConfirmed, assertProposalCurrent, confirmProposal, prepareProposal, reviseRequirements } from "./domain/proposals";
import { bookingHash } from "./domain/crm";

/** Additive Phase 7 metadata. Initial OpenCode policy, corrected by Codex. */
export type RecoveryFailure = "not_found" | "upstream_http" | "deadline" | "malformed_receipt" | "missing_credentials" | "audit_unavailable";
export interface RecoveryMeta {
  firstAt: number;
  nextAt: number;
  attempts: number;
  lastClassification: "unresolved" | "operator_review" | "completed" | RecoveryFailure | null;
  lastFailure?: RecoveryFailure;
  terminal: boolean;
}
export interface InquiryOperation { request: BookingRequest; state: "dispatching" | "pending" | "confirmed" | "rejected"; result: BookingResult | null; attempts: number; recovery?: RecoveryMeta }
export interface CallbackRecovery {
  firstAt: number;
  nextAt: number;
  attempts: number;
  maxAttempts: number;
  lastClassification: "unresolved" | "operator_review" | "completed" | RecoveryFailure | null;
  lastFailure?: RecoveryFailure;
  terminal: boolean;
}
export interface CallbackOperation { id: string; contact: Contact; reason: string; relatedVisitId: string | null; result: { status: "ok"; callback: Callback } | null; recovery?: CallbackRecovery }
export interface InquiryState extends InquiryStatus {
  schema: 2; stage: InquiryStage; requirements: VersionedRequirements | null; properties: Record<string, Property>; slots: Record<string, Slot>;
  proposal: Proposal | null; proposalVersion: number; operations: Record<string, InquiryOperation>; callbacks: Record<string, CallbackOperation>;
  /** Additive Phase 7 audit/archive/retention metadata. Optional and safe. */
  maintenance?: import("./audit-maintenance").MaintenanceState;
  /** Additive Phase 7 hosted fixture metadata. Only exerciseMaintenanceFixture may create/change it. */
  maintenanceFixture?: MaintenanceFixture;
}

/** Additive Phase 7 hosted lifecycle fixture metadata. Synthetic only, never a real caller. */
export interface MaintenanceFixture {
  holdUntil: number;
  seeded: boolean;
  loseNextBatchAck: boolean;
  /**
   * Set by the fixture hooks after _assertFixture passes. Survives legitimate
   * pruning since it lives on maintenanceFixture, not on the audit array.
   * Required before the hold affects scheduling or the lost-ack fault injects.
   */
  authorized?: boolean;
}
export function newInquiry(status?: Partial<InquiryStatus>): InquiryState {
  return { schema: 2, inquiryId: status?.inquiryId ?? "", initialized: status?.initialized ?? false, binding: status?.binding ?? null, accessCount: status?.accessCount ?? 0, lastToolAt: status?.lastToolAt ?? null, lastToolName: status?.lastToolName ?? null, audit: status?.audit ?? [], stage: "discovery", requirements: null, properties: {}, slots: {}, proposal: null, proposalVersion: 0, operations: {}, callbacks: {} };
}
export function audit(state: InquiryState, source: string, purpose: string, detail: string, extra: Partial<AuditEvent> = {}) {
  if (state.audit.length >= 500) throw new DomainError("dependency_failure", "Inquiry audit capacity reached; operator review required");
  const last = state.audit.at(-1)?.seq ?? 0;
  const stored = state.maintenance?.auditHighWaterSeq ?? 0;
  const seq = Math.max(last, stored) + 1;
  state.audit.push({ seq, at: Math.floor(Date.now() / 1000), source, purpose, outcome: "ok", detail, ...extra });
  if (state.maintenance) state.maintenance.auditHighWaterSeq = Math.max(state.maintenance.auditHighWaterSeq, seq);
}
export function assertScope(state: InquiryState, credential: McpCredentialPayload): void {
  const b = state.binding;
  if (!b || !state.initialized || credential.aud !== MCP_AUDIENCE || credential.aid !== ASSISTANT_ID || b.assistantId !== credential.aid || credential.cid !== b.callControlId || credential.iid !== b.inquiryId || credential.agt !== b.agentTarget || credential.be !== b.bookingEnabled) throw new DomainError("unauthorized", "Credential does not match this call");
}
function locked(s: InquiryState) { return s.stage === "dispatching" || s.stage === "pending" || s.stage === "booked" || s.stage === "callback_requested" || s.stage === "closed"; }
function editable(s: InquiryState) { if (locked(s)) throw new DomainError("conflict", "An existing request must be resolved or changed through an advisor callback"); }
function context(s: InquiryState, property?: Property, slot?: Slot, contact?: Contact) {
  if (!s.requirements || !property || !slot || !contact) throw new DomainError("invalid_transition", "Discover requirements and select a property and slot first");
  return { requirements: s.requirements, property, slot, contact };
}
function refs(property: Property) { return [{ id: property.id, version: property.version, fields: Object.keys(property) }]; }
export interface ActionResult { status: "ok" | "rejected" | "error"; data?: unknown; code?: string; message?: string }

/** Trusted application commands. Never expose this dispatch surface as an MCP tool. */
export function applyAction(s: InquiryState, kind: string, raw: unknown, now: string): unknown {
  const o = record(raw);
  switch (kind) {
    case "requirements": {
      const revision = reviseRequirements(s.requirements, o.requirements);
      if (revision.invalidatesProposal) {
        if (s.requirements) {
          const old = s.requirements.value, next = revision.requirements.value, relaxed: string[] = [];
          if (old.budgetMaxMinor !== null && (next.budgetMaxMinor === null || next.budgetMaxMinor > old.budgetMaxMinor)) relaxed.push("budget");
          if (old.minBedrooms !== null && (next.minBedrooms === null || next.minBedrooms < old.minBedrooms)) relaxed.push("minBedrooms");
          if (old.localities.length && (!next.localities.length || next.localities.some(l => !old.localities.includes(l)))) relaxed.push("localities");
          if (old.possession !== null && next.possession !== old.possession) relaxed.push("possession");
          if (old.requiredAmenities.some(a => !next.requiredAmenities.includes(a))) relaxed.push("requiredAmenities");
          const allowed = Array.isArray(o.authorizedChanges) ? o.authorizedChanges : [];
          if (relaxed.length && (relaxed.some(field => !allowed.includes(field)) || typeof o.changeUtterance !== "string" || !o.changeUtterance.trim())) throw new DomainError("conflict", "Ask which requirements the caller permits you to change before broadening this search");
        }
        editable(s); s.requirements = revision.requirements; s.proposal = null; s.properties = {}; s.slots = {}; s.stage = "discovery";
        audit(s, "mcp:search_properties", "requirements-update", "Material requirement changes invalidate earlier choices and confirmation", { criteria: { requirementsVersion: s.requirements.version, requirements: s.requirements.value, budgetPhrase: o.budgetPhrase ?? null, authorizedChanges: o.authorizedChanges ?? [], ...(typeof o.changeUtterance === "string" ? { authorizationProvenance: "assistant_reported", authorizationQuoteHash: createHash("sha256").update(o.changeUtterance).digest("hex") } : {}) } });
      }
      return s.requirements;
    }
    case "search_result": {
      if (!s.requirements || s.requirements.version !== o.version) throw new DomainError("stale_proposal", "Requirements changed while the lookup was running");
      if (!Array.isArray(o.properties) || o.properties.length > 5) throw new DomainError("dependency_failure", "Invalid catalog response");
      const properties = o.properties.map(parseProperty);
      for (const p of properties) {
        if (unmetConstraints(p, s.requirements.value).length) throw new DomainError("dependency_failure", "Catalog response violates hard filters");
        s.properties[p.id] = p;
      }
      if (!locked(s)) s.stage = properties.length ? "shortlisted" : "discovery";
      audit(s, "demo_crm:properties", "search-properties", "Applied every requested hard filter; no constraints silently relaxed", { records: properties.flatMap(refs), fieldsRetrieved: properties.length ? Object.keys(properties[0]!) : [], fieldsExposed: ["id", "version", "title", "priceMinor", "currency", "bedrooms", "locality", "possession"], criteria: { requirementsVersion: s.requirements.version, requirements: s.requirements.value } });
      return properties;
    }
    case "property_result": {
      const p = parseProperty(o.property); s.properties[p.id] = p;
      const fields = Array.isArray(o.fields) ? o.fields.map(f => text(f, "field")) : [];
      audit(s, "demo_crm:property", "property-details", "Return only source-backed requested facts; null means unknown", { records: refs(p), fieldsRetrieved: Object.keys(p), fieldsExposed: ["id", "version", ...fields, ...(fields.includes("priceMinor") ? ["priceDisplay", "priceSpoken"] : [])] });
      return p;
    }
    case "validation_read": {
      const purpose = o.purpose;
      if (!["property-details", "visit-slot-validation", "proposal-validation", "booking-validation"].includes(purpose as string)) throw new DomainError("invalid_input", "Invalid access purpose");
      const records: NonNullable<AuditEvent["records"]> = [];
      if (o.property) { const p = parseProperty(o.property); records.push(...refs(p)); }
      if (o.slot) { const slot = parseSlot(o.slot); records.push({ id: slot.id, version: slot.version, fields: Object.keys(slot) }); }
      if (!records.length) throw new DomainError("invalid_input", "A source record is required");
      audit(s, "demo_crm:read", purpose as string, "Source record accessed for validation; no facts exposed to the caller by this step", { records, fieldsRetrieved: records.flatMap(r => r.fields), fieldsExposed: [] });
      return { audited: true };
    }
    case "slots_result": {
      const p = parseProperty(o.property);
      if (!s.requirements || unmetConstraints(p, s.requirements.value).length) throw new DomainError("no_match", "This property does not meet current requirements");
      if (!Array.isArray(o.slots) || o.slots.length > 32) throw new DomainError("dependency_failure", "Invalid availability response");
      const slots = o.slots.map(parseSlot);
      if (slots.some(slot => !slot.available || Date.parse(slot.startAt) <= Date.parse(now))) throw new DomainError("dependency_failure", "Availability contains stale or unavailable slots");
      if (typeof o.requestedDate === "string" && selectSlots(slots, o.requestedDate, o.period as "any" | "morning" | "afternoon", now).length !== slots.length) throw new DomainError("dependency_failure", "Availability does not match the requested date and period");
      const next = o.nextAvailableDate ?? null;
      if (next !== null && (typeof next !== "string" || typeof o.requestedDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(next) || next <= o.requestedDate || slots.length > 0)) throw new DomainError("dependency_failure", "Invalid availability suggestion");
      s.properties[p.id] = p;
      for (const slot of slots) s.slots[slot.id] = slot;
      if (!locked(s)) s.stage = "selected";
      audit(s, "demo_crm:slots", "visit-slots", "Availability lookup is not a reservation; booking rechecks advisor capacity", { records: slots.map(slot => ({ id: slot.id, version: slot.version, fields: ["startAt", "endAt", "available", "advisorId"] })), fieldsRetrieved: ["startAt", "endAt", "version", "available", "advisorId", ...(next ? ["nextAvailableDate"] : [])], fieldsExposed: ["id", "startAt", "endAt", "timezone", "version", ...(next ? ["nextAvailableDate"] : [])], ...(typeof o.requestedDate === "string" ? { criteria: { requestedDate: o.requestedDate, period: o.period, nextAvailableDate: next } } : {}) });
      return slots;
    }
    case "prepare": {
      editable(s);
      const p = parseProperty(o.property), slot = parseSlot(o.slot), contact = parseContact(o.contact);
      if (!s.properties[p.id] || !s.slots[slot.id]) throw new DomainError("invalid_transition", "Use the returned property and slot IDs first");
      const c = context(s, p, slot, contact);
      if (s.proposal) {
        try { assertProposalCurrent(s.proposal, c, now); return s.proposal; } catch (e) { if (!(e instanceof DomainError)) throw e; }
      }
      s.properties[p.id] = p; s.slots[slot.id] = slot;
      s.proposal = prepareProposal("pr_" + randomUUID(), ++s.proposalVersion, c, now); s.stage = "proposed";
      audit(s, "policy:proposal", "prepare-visit", "Read back exact property, absolute time, timezone and contact before asking for acceptance", { records: [...refs(p), { id: slot.id, version: slot.version, fields: ["startAt", "endAt", "available"] }], fieldsRetrieved: ["contact.name", "contact.phone"], fieldsExposed: ["proposalId", "proposalVersion", "summary", "expiresAt"] });
      return s.proposal;
    }
    case "confirm": {
      editable(s);
      const input = parseToolInput("confirm_visit_proposal", o), proposal = s.proposal;
      if (!proposal || proposal.id !== input.proposalId || proposal.version !== input.proposalVersion) throw new DomainError("stale_proposal", "Confirm the current proposal version");
      if (input.acceptance !== "accepted") {
        assertProposalCurrent(proposal, context(s, s.properties[proposal.propertyId], s.slots[proposal.slotId], proposal.contact), now);
        s.proposal = { ...proposal, confirmation: null }; s.stage = "proposed";
        audit(s, "assistant_reported", "confirmation-withdrawn", "Rejected or ambiguous observation withdraws previous acceptance", { outcome: "rejected" });
        return { proposalId: proposal.id, proposalVersion: proposal.version, confirmation: input.acceptance, provenance: "assistant_reported" };
      }
      s.proposal = confirmProposal(proposal, context(s, s.properties[proposal.propertyId], s.slots[proposal.slotId], proposal.contact), { acceptance: input.acceptance, utterance: input.utterance, provenance: "assistant_reported", observedAt: now }, now);
      s.stage = "confirmed";
      audit(s, "assistant_reported", "confirm-proposal", "Recorded an explicit acceptance observation for the current exact proposal; not independently verified consent");
      return { proposalId: proposal.id, proposalVersion: proposal.version, confirmation: "accepted", provenance: "assistant_reported" };
    }
    case "current_operation": {
      return Object.values(s.operations).find(op => op.request.proposalId === o.proposalId && op.request.proposalVersion === o.proposalVersion) ?? null;
    }
    case "proposal_for_booking": {
      const input = parseToolInput("create_site_visit", o), p = s.proposal;
      if (!p || p.id !== input.proposalId || p.version !== input.proposalVersion) throw new DomainError("stale_proposal", "Current confirmed proposal required");
      assertConfirmed(p, context(s, s.properties[p.propertyId], s.slots[p.slotId], p.contact), now);
      return { propertyId: p.propertyId, slotId: p.slotId };
    }
    case "claim": {
      const input = parseToolInput("create_site_visit", { proposalId: o.proposalId, proposalVersion: o.proposalVersion });
      const existing = Object.values(s.operations).find(op => op.request.proposalId === input.proposalId && op.request.proposalVersion === input.proposalVersion);
      if (existing) return existing;
      if (!s.binding?.bookingEnabled || o.bookingEnabled !== true) throw new DomainError("conflict", "Booking is disabled; an advisor callback is available");
      editable(s);
      const proposal = s.proposal, p = parseProperty(o.property), slot = parseSlot(o.slot);
      if (!proposal || proposal.id !== input.proposalId || proposal.version !== input.proposalVersion) throw new DomainError("stale_proposal", "Current confirmed proposal required");
      assertConfirmed(proposal, context(s, p, slot, proposal.contact), now);
      if (Object.keys(s.operations).length >= 10) throw new DomainError("dependency_failure", "Inquiry operation capacity reached");
      const operationId = "op_" + createHash("sha256").update(s.inquiryId + "|" + proposal.id + "|" + proposal.version).digest("hex").slice(0, 32);
      const values = { operationId, proposalId: proposal.id, proposalVersion: proposal.version, propertyId: p.id, propertyVersion: p.version, slotId: slot.id, slotVersion: slot.version, contact: proposal.contact };
      const request: BookingRequest = { ...values, requestHash: bookingHash(values) };
      const operation: InquiryOperation = { request, state: "dispatching", result: null, attempts: 1 };
      s.operations[operationId] = operation; s.stage = "dispatching";
      audit(s, "policy:booking", "dispatch-claim", "Persisted immutable request and stable operation ID before contacting the booking authority", { operationId });
      return operation;
    }
    case "operation": {
      const id = text(o.operationId, "operationId"), operation = s.operations[id];
      if (!operation) throw new DomainError("unauthorized", "Operation does not belong to this call");
      return operation;
    }
    case "settle": {
      const id = text(o.operationId, "operationId"), operation = s.operations[id];
      if (!operation) throw new DomainError("unauthorized", "Operation does not belong to this call");
      if (operation.state === "confirmed" || operation.state === "rejected") return operation.result;
      const result = record(o.result);
      if (result.status === "confirmed") {
        const visit = record(result.visit), expected = operation.request;
        if (visit.operationId !== id || visit.propertyId !== expected.propertyId || visit.slotId !== expected.slotId || JSON.stringify(parseContact(visit.contact)) !== JSON.stringify(expected.contact) || typeof visit.id !== "string" || typeof visit.createdAt !== "string" || typeof visit.advisorId !== "string") throw new DomainError("dependency_failure", "Booking receipt does not match the immutable request");
        operation.state = "confirmed"; s.stage = "booked";
      } else if (result.status === "rejected" && typeof result.code === "string" && typeof result.message === "string") { operation.state = "rejected"; s.stage = "selected"; }
      else if (result.status === "pending" && result.operationId === id) { operation.state = "pending"; s.stage = "pending"; }
      else throw new DomainError("dependency_failure", "Malformed booking outcome");
      operation.result = result as unknown as BookingResult;
      audit(s, "demo_crm:booking", "booking-outcome", operation.state === "pending" ? "Acknowledgment uncertain; reconcile using the original operation ID" : "Recorded the authoritative booking result", { operationId: id });
      return operation.result;
    }
    case "callback_claim": {
      const input = parseToolInput("request_advisor_callback", o);
      const confirmed = Object.values(s.operations).find(op => op.result?.status === "confirmed");
      const relatedVisitId = confirmed?.result?.status === "confirmed" ? confirmed.result.visit.id : null;
      const prior = Object.values(s.callbacks).find(op => (op.relatedVisitId ?? null) === relatedVisitId && op.reason === input.reason && JSON.stringify(op.contact) === JSON.stringify(input.contact));
      if (prior) { prior.relatedVisitId ??= null; return prior; }
      const id = "cbop_" + createHash("sha256").update(JSON.stringify({ inquiryId: s.inquiryId, relatedVisitId, ...input })).digest("hex").slice(0, 32);
      if (s.callbacks[id]) return s.callbacks[id];
      if (Object.keys(s.callbacks).length >= 10) throw new DomainError("dependency_failure", "Callback capacity reached");
      const operation: CallbackOperation = { id, ...input, relatedVisitId, result: null }; s.callbacks[id] = operation;
      audit(s, "policy:callback", "callback-claim", "Persisted a stable callback request before dispatch", { operationId: id });
      return operation;
    }
    case "callback_settle": {
      const id = text(o.operationId, "operationId"), operation = s.callbacks[id];
      if (!operation) throw new DomainError("unauthorized", "Callback does not belong to this call");
      if (operation.result) return operation.result;
      const result = record(o.result), callback = record(result.callback);
      if (result.status !== "ok" || callback.operationId !== id || callback.reason !== operation.reason || (callback.relatedVisitId ?? null) !== operation.relatedVisitId || JSON.stringify(parseContact(callback.contact)) !== JSON.stringify(operation.contact)) throw new DomainError("dependency_failure", "Invalid callback acknowledgment");
      operation.result = result as unknown as { status: "ok"; callback: Callback }; s.stage = "callback_requested";
      if (operation.recovery) { operation.recovery.terminal = true; operation.recovery.lastClassification = "completed"; operation.recovery.nextAt = Math.floor(Date.now() / 1000); }
      audit(s, "demo_crm:callback", "callback-acknowledged", "Advisor callback recorded by the authority; no live transfer or sent message is claimed", { operationId: id });
      return operation.result;
    }
    default: throw new DomainError("invalid_input", "Unknown application action");
  }
}
