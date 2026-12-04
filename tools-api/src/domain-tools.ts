import type { McpCredentialPayload } from "../../shared/types";
import { CRM_BASE_URL } from "../../shared/platform";
import { AMENITIES, DomainError, parseProperty, parseSlot, parseToolInput, record, type BookingResult, type Property, type Slot, type ToolName, type VersionedRequirements } from "../../shared/domain/contracts";
import { resolveDate } from "../../shared/domain/catalog";
import type { ActionResult, CallbackOperation, InquiryOperation } from "../../shared/inquiry-state";
import { within } from "../../shared/deadline";
import { formatINRMinor } from "../../shared/domain/money";
import { logEvent, correlation } from "../../shared/observability";
export interface DomainActor { execute(credential: McpCredentialPayload, action: string, input: unknown): Promise<ActionResult> }
export interface ConfigKv { get<T>(key: string, opts: { type: "json" }): Promise<T | null>; put?(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> }
type PublicResult = Record<string, unknown>;
interface Dependencies { actor: DomainActor; credential: McpCredentialPayload; config: ConfigKv; fetcher?: typeof fetch; now?: () => string }
class CrmError extends Error { constructor(public readonly status: number) { super("CRM request failed"); } }
export const CRM_DEADLINES = { readMs: 3000, writeMs: 1800 } as const;
const propertySummary = (p: Property) => ({ id: p.id, version: p.version, title: p.title, locality: p.locality, priceMinor: p.priceMinor, priceDisplay: formatINRMinor(p.priceMinor).display, priceSpoken: formatINRMinor(p.priceMinor).spoken, currency: p.currency, bedrooms: p.bedrooms, possession: p.possession });
export async function runDomainTool(name: ToolName, raw: unknown, deps: Dependencies): Promise<PublicResult> {
  const start = performance.now();
  const result = await executeDomainTool(name, raw, deps);
  logEvent("tools-api", "tool_result", { tool: name, inquiry_id: deps.credential.iid, call_ref: correlation(deps.credential.cid), operation_id: result.operationId, outcome: result.status === "rejected" ? "rejected" : result.outcome, reason: result.code, duration_ms: performance.now() - start });
  return result;
}
async function executeDomainTool(name: ToolName, raw: unknown, deps: Dependencies): Promise<PublicResult> {
  const { actor, credential } = deps, fetcher = deps.fetcher ?? fetch, now = deps.now ?? (() => new Date().toISOString());
  // A single extra read attempt per tool invocation, including parallel reads.
  // Booking and callback POSTs retain their existing uncertain-write behavior.
  let readRetryAvailable = true;
  let crmFailure: { service: "crm"; action: string; reason: string; attempt: number; upstreamStatus?: number } | undefined;
  async function action<T>(kind: string, input: unknown): Promise<T> {
    const result = await actor.execute(credential, kind, input);
    if (result.status !== "ok") throw new DomainError((result.code ?? "dependency_failure") as DomainError["code"], result.message ?? "Request rejected");
    return result.data as T;
  }
  async function crm<T>(path: string, body?: unknown): Promise<T> {
    const secret = process.env.CRM_SERVICE_TOKEN;
    if (!secret) throw new DomainError("dependency_failure", "Service is temporarily unavailable");
    const readOnly = body === undefined || path === "/properties";
    const deadlineMs = readOnly ? CRM_DEADLINES.readMs : CRM_DEADLINES.writeMs;
    const crmAction = path === "/properties" ? "catalog_search" : path.startsWith("/properties/") ? "property_read" : path.startsWith("/slots") ? "availability_read" : path.startsWith("/operations/") ? "operation_read" : path === "/bookings" ? "booking_write" : "callback_write";
    for (let attempt = 1; ; attempt++) {
      const started = performance.now();
      try {
        return await within((async () => {
          const response = await fetcher(CRM_BASE_URL + path, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(deadlineMs) });
          if (!response.ok) throw new CrmError(response.status);
          return await response.json() as T;
        })(), deadlineMs);
      } catch (error) {
        const deadline = error instanceof Error && (["TimeoutError", "AbortError"].includes(error.name) || error.message === "dependency deadline");
        const reason = error instanceof CrmError ? "upstream_http" : error instanceof SyntaxError ? "invalid_json" : deadline ? "deadline" : "unavailable";
        const transient = error instanceof CrmError ? [408, 429, 500, 502, 503, 504].includes(error.status) : !(error instanceof SyntaxError);
        const retrying = readOnly && readRetryAvailable && transient;
        logEvent("tools-api", "crm_request_failed", { inquiry_id: credential.iid, tool: name, crm_action: crmAction, attempt, reason, upstream_status: error instanceof CrmError ? error.status : undefined, retrying, duration_ms: performance.now() - started });
        if (!retrying) {
          // Preserve only fixed classifications in the transcript when the
          // bounded native log window no longer contains the failed request.
          crmFailure = { service: "crm", action: crmAction, reason, attempt, ...(error instanceof CrmError ? { upstreamStatus: error.status } : {}) };
          throw error;
        }
        readRetryAvailable = false;
      }
    }
  }
  async function propertyRead(id: string, purpose: string) {
    const property = parseProperty(await crm("/properties/" + encodeURIComponent(id)));
    await action("validation_read", { property, purpose }); return property;
  }
  async function slotRead(id: string, purpose: string) {
    const slot = parseSlot(await crm("/slots/" + encodeURIComponent(id)));
    await action("validation_read", { slot, purpose }); return slot;
  }
  async function pending(op: InquiryOperation): Promise<PublicResult> {
    const result: BookingResult = { status: "pending", operationId: op.request.operationId, retryAfterMs: 1000 };
    try { await action("settle", { operationId: op.request.operationId, result }); } catch { /* Durable dispatch claim still exists; audit finalization can be reconciled later. */ }
    return { ...result, outcome: "pending", message: "The booking result is not yet confirmed. Check this same operation before promising a visit." };
  }
  async function dispatch(op: InquiryOperation, reconcile: boolean, fault?: { profile: string; expiresAt: number } | null): Promise<PublicResult> {
    if (op.result && op.state !== "pending" && op.state !== "dispatching") return { ...op.result, outcome: op.result.status };
    try {
      let result: BookingResult;
      if (reconcile) {
        try {
          const stored = await crm<{ kind: string; result: BookingResult }>("/operations/" + encodeURIComponent(op.request.operationId));
          if (stored.kind !== "booking") return pending(op);
          result = stored.result;
        } catch (e) {
          if (!(e instanceof CrmError) || e.status !== 404) return pending(op);
          // Not-found is not proof a delayed write cannot arrive. Resend the SAME immutable operation.
          result = await crm<BookingResult>("/bookings", op.request);
        }
      } else {
        // Operator-only, expiring and call-scoped fault. No model argument can arm it.
        result = await crm<BookingResult>("/bookings", op.request);
        if (fault?.profile === "discard_booking_ack" && Number.isFinite(fault.expiresAt) && fault.expiresAt > Date.now()) {
          logEvent("tools-api", "injected_ack_discard", { inquiry_id: credential.iid, operation_id: op.request.operationId, outcome: "injected" });
          return pending(op);
        }
      }
      const settled = await action<BookingResult>("settle", { operationId: op.request.operationId, result });
      return { ...settled, outcome: settled.status, operationId: op.request.operationId };
    } catch { return pending(op); }
  }
  try {
    switch (name) {
      case "search_properties": {
        const input = parseToolInput(name, raw), req = await action<VersionedRequirements>("requirements", input);
        const found = await crm<{ properties: unknown[]; totalMatches: number; unmet: unknown }>("/properties", { requirements: input.requirements });
        if (!Array.isArray(found.properties) || !Number.isSafeInteger(found.totalMatches)) throw new DomainError("dependency_failure", "Invalid catalog response");
        const properties = await action<Property[]>("search_result", { version: req.version, properties: found.properties });
        const reasons = new Set<string>();
        for (const values of Object.values(record(found.unmet))) {
          if (!Array.isArray(values) || values.some(value => !["budgetMaxMinor", "minBedrooms", "localities", "possession", "requiredAmenities"].includes(value))) throw new DomainError("dependency_failure", "Invalid search diagnostics");
          for (const value of values) reasons.add(value as string);
        }
        return { status: "ok", outcome: properties.length ? "matched" : "no_match", properties: properties.map(propertySummary), totalMatches: found.totalMatches, unmetConstraints: [...reasons], interpretedBudget: req.value.budgetMaxMinor === null ? null : formatINRMinor(req.value.budgetMaxMinor), requirementsVersion: req.version, proposal_state: "none", confirmation_status: "none", timezone: "Asia/Kolkata", priceInstruction: "Speak priceSpoken/priceDisplay as returned. Do not calculate unit conversions." };
      }
      case "get_property_details": {
        const input = parseToolInput(name, raw);
        const map: Record<string, string> = { priceminor: "priceMinor", bedrooms: "bedrooms", locality: "locality", possession: "possession", ...Object.fromEntries(AMENITIES.map(a => [a, a])) };
        const fields = input.fields.length ? input.fields.map(f => map[f]) : ["priceMinor", "bedrooms", "locality", "possession", "parking", "lift", "accessible"];
        if (fields.some(f => !f)) throw new DomainError("invalid_input", "Unsupported property detail");
        const p = await propertyRead(input.propertyId, "property-details");
        await action("property_result", { property: p, fields });
        const facts = Object.fromEntries(fields.map(field => {
          const value = (AMENITIES as readonly string[]).includes(field!) ? p.amenities[field as typeof AMENITIES[number]] : (p as unknown as Record<string, unknown>)[field!];
          return [field, { known: value !== null, value }];
        }));
        return { status: "ok", outcome: "facts", propertyId: p.id, version: p.version, updatedAt: p.updatedAt, facts, ...(fields.includes("priceMinor") ? { priceDisplay: formatINRMinor(p.priceMinor).display, priceSpoken: formatINRMinor(p.priceMinor).spoken } : {}) };
      }
      case "get_visit_slots": {
        const input = parseToolInput(name, raw), date = resolveDate(input.date, now());
        const p = await propertyRead(input.propertyId, "visit-slot-validation");
        const result = await crm<unknown>("/slots?" + new URLSearchParams({ propertyId: p.id, date, period: input.period, includeNext: "true" }));
        const availability = Array.isArray(result) ? { slots: result, nextAvailableDate: null } : record(result);
        const next = availability.nextAvailableDate ?? null;
        if (next !== null && (typeof next !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(next) || next <= date || !Number.isFinite(Date.parse(next)) || new Date(next).toISOString().slice(0, 10) !== next)) throw new DomainError("dependency_failure", "Invalid next availability date");
        const accepted = await action<Slot[]>("slots_result", { property: p, slots: availability.slots, requestedDate: date, period: input.period, nextAvailableDate: next });
        return { status: "ok", outcome: accepted.length ? "available" : "no_slots", propertyId: p.id, date, timezone: "Asia/Kolkata", slots: accepted.map(s => ({ id: s.id, version: s.version, startAt: s.startAt, endAt: s.endAt, timezone: s.timezone })), nextAvailableDate: accepted.length ? null : next, reservation: false, ...(next ? { suggestionInstruction: "Offer this later date and ask whether it suits the caller. Check its slots after they agree; this suggestion is not a reservation." } : {}) };
      }
      case "prepare_visit": {
        const input = parseToolInput(name, raw);
        const [property, slot] = await Promise.all([propertyRead(input.propertyId, "proposal-validation"), slotRead(input.slotId, "proposal-validation")]);
        const proposal = await action<{ id: string; version: number; summary: string; expiresAt: string }>("prepare", { property, slot, contact: input.contact });
        return { status: "ok", outcome: "prepared", proposal_state: "prepared", proposalId: proposal.id, proposalVersion: proposal.version, summary: proposal.summary, expiresAt: proposal.expiresAt, confirmation_status: "none", message: "Read this exact summary and ask for explicit agreement. No booking has been made." };
      }
      case "confirm_visit_proposal": {
        const input = parseToolInput(name, raw), observation = await action<{ confirmation: string; proposalId: string; proposalVersion: number; provenance: string }>("confirm", input);
        return { status: "ok", outcome: observation.confirmation, ...observation, confirmation_status: observation.confirmation, proposal_state: observation.confirmation === "accepted" ? "confirmed" : observation.confirmation === "ambiguous" ? "prepared" : "none" };
      }
      case "create_site_visit": {
        const input = parseToolInput(name, raw), existing = await action<InquiryOperation | null>("current_operation", input);
        if (existing) return dispatch(existing, true);
        // getDomain facts stay private to this trusted server; the model cannot supply them.
        const proposal = await action<{ propertyId: string; slotId: string }>("proposal_for_booking", input);
        const flag = within(deps.config.get<{ booking_enabled: boolean }>("config", { type: "json" }), 2500).then(cfg => {
          if (!cfg || typeof cfg.booking_enabled !== "boolean") throw new DomainError("dependency_failure", "Booking configuration is temporarily unavailable; no booking was sent");
          return cfg.booking_enabled;
        }, () => { throw new DomainError("dependency_failure", "Booking configuration is temporarily unavailable; no booking was sent"); });
        const faultRead = within(deps.config.get<{ profile: string; expiresAt: number }>("fault_" + credential.iid, { type: "json" }), 2500).catch(() => null);
        const [property, slot, bookingEnabled, fault] = await Promise.all([propertyRead(proposal.propertyId, "booking-validation"), slotRead(proposal.slotId, "booking-validation"), flag, faultRead]);
        const operation = await action<InquiryOperation>("claim", { ...input, property, slot, bookingEnabled });
        return dispatch(operation, false, fault);
      }
      case "get_visit_operation_status": {
        const input = parseToolInput(name, raw), operation = await action<InquiryOperation>("operation", input);
        return dispatch(operation, true);
      }
      case "request_advisor_callback": {
        const input = parseToolInput(name, raw), op = await action<CallbackOperation>("callback_claim", input);
        if (op.result) return { ...op.result, outcome: "acknowledged" };
        try {
          const result = await crm("/callbacks", { operationId: op.id, contact: op.contact, reason: op.reason, relatedVisitId: op.relatedVisitId });
          const saved = await action<Record<string, unknown>>("callback_settle", { operationId: op.id, result });
          return { ...saved, outcome: "acknowledged" };
        } catch { return { status: "pending", outcome: "pending", operationId: op.id, message: "Callback is not yet confirmed. Retry the identical request; do not promise an advisor has received it." }; }
      }
    }
  } catch (e) {
    const code = e instanceof DomainError ? e.code : "dependency_failure";
    return { status: code === "dependency_failure" ? "error" : "rejected", outcome: "error", code, message: e instanceof DomainError ? e.message : "Current information is temporarily unavailable; please retry", ...(crmFailure ? { dependency: crmFailure } : {}), proposal_state: "none", confirmation_status: "error" };
  }
}
