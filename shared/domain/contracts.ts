/** Pure, runtime-validated domain contracts. Dates are UTC ISO strings, money INR paise. */
import { BudgetParseError, parseBudgetMinor } from "./money";
export type ErrorCode = "invalid_input" | "no_match" | "unknown_fact" | "invalid_transition" | "stale_proposal" | "expired_proposal" | "confirmation_required" | "slot_unavailable" | "conflict" | "unauthorized" | "dependency_failure";
export class DomainError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly field?: string) {
    super(message); this.name = "DomainError";
  }
}
export type Possession = "ready" | "under_construction";
export const AMENITIES = ["parking", "lift", "power_backup", "gym", "pool", "accessible"] as const;
export type Amenity = typeof AMENITIES[number];
export interface SourceRef { system: "demo_crm"; recordType: "property" | "slot" | "faq"; id: string; version: number; updatedAt: string; fields: string[] }
export interface Property {
  id: string; version: number; title: string; locality: string; priceMinor: number; currency: "INR";
  bedrooms: number; possession: Possession; amenities: Record<Amenity, boolean | null>; updatedAt: string;
}
export interface Requirements { budgetMaxMinor: number | null; minBedrooms: number | null; localities: string[]; possession: Possession | null; requiredAmenities: Amenity[] }
export interface VersionedRequirements { version: number; value: Requirements }
export interface Contact { name: string; phone: string }
export interface Slot { id: string; version: number; advisorId: string; startAt: string; endAt: string; timezone: "Asia/Kolkata"; available: boolean; updatedAt: string }
export interface ConfirmationObservation { acceptance: "accepted" | "rejected" | "ambiguous"; utterance: string; provenance: "assistant_reported"; observedAt: string }
export interface Proposal {
  id: string; version: number; requirementsVersion: number; propertyId: string; propertyVersion: number;
  slotId: string; slotVersion: number; contact: Contact; summary: string; hash: string;
  createdAt: string; expiresAt: string; confirmation: ConfirmationObservation | null;
}
export type OperationState = "prepared" | "dispatching" | "pending" | "confirmed" | "rejected" | "operator_review";
export interface Visit { id: string; operationId: string; propertyId: string; slotId: string; advisorId: string; contact: Contact; createdAt: string }
export interface BookingRequest { operationId: string; requestHash: string; proposalId: string; proposalVersion: number; propertyId: string; propertyVersion: number; slotId: string; slotVersion: number; contact: Contact }
export interface Operation { id: string; request: BookingRequest; state: OperationState; attempts: number; receipt: Visit | null; nextRecoveryAt: string | null }
export interface Callback { id: string; operationId: string; contact: Contact; reason: string; createdAt: string; relatedVisitId?: string | null }
export type Failure = { status: "rejected"; code: ErrorCode; message: string } | { status: "error"; code: ErrorCode; message: string; retryable: boolean };
export type Result<T> = { status: "ok"; data: T; sources: SourceRef[] } | Failure;
export type BookingResult = { status: "confirmed"; visit: Visit } | { status: "pending"; operationId: string; retryAfterMs: number } | Failure;
export type InquiryStage = "discovery" | "shortlisted" | "selected" | "proposed" | "confirmed" | "dispatching" | "pending" | "booked" | "callback_requested" | "closed";

const TRANSITIONS: Record<InquiryStage, readonly InquiryStage[]> = {
  discovery: ["shortlisted", "callback_requested", "closed"],
  shortlisted: ["discovery", "selected", "callback_requested", "closed"],
  selected: ["discovery", "shortlisted", "proposed", "callback_requested", "closed"],
  proposed: ["discovery", "selected", "confirmed", "callback_requested", "closed"],
  confirmed: ["discovery", "selected", "proposed", "dispatching", "callback_requested", "closed"],
  dispatching: ["pending", "booked", "selected"],
  pending: ["booked", "selected", "callback_requested"],
  booked: ["callback_requested", "closed"], callback_requested: ["closed"], closed: [],
};
export function transition(from: InquiryStage, to: InquiryStage): InquiryStage {
  if (!TRANSITIONS[from]?.includes(to)) throw new DomainError("invalid_transition", `Cannot move ${from} to ${to}`);
  return to;
}
export function record(value: unknown, field = "input"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DomainError("invalid_input", `${field} must be an object`, field);
  return value as Record<string, unknown>;
}
export function onlyKeys(o: Record<string, unknown>, keys: readonly string[]): void {
  const extra = Object.keys(o).find(k => !keys.includes(k));
  if (extra) throw new DomainError("invalid_input", `Unsupported field: ${extra}`, extra);
}
export function text(value: unknown, field: string, max = 120): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) throw new DomainError("invalid_input", `Invalid ${field}`, field);
  const result = value.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!result || result.length > max) throw new DomainError("invalid_input", `Invalid ${field}`, field);
  return result;
}
export function integer(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new DomainError("invalid_input", `Invalid ${field}`, field);
  return value;
}
export function utcDate(value: unknown, field = "date"): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) throw new DomainError("invalid_input", `${field} must be a UTC ISO datetime`, field);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().replace(".000Z", "Z") !== value.replace(".000Z", "Z")) throw new DomainError("invalid_input", `Invalid ${field}`, field);
  return date.toISOString();
}
function stringList(value: unknown, field: string, max = 12): string[] {
  if (!Array.isArray(value) || value.length > max) throw new DomainError("invalid_input", `Invalid ${field}`, field);
  return [...new Set(value.map(v => text(v, field, 80).toLowerCase()))].sort();
}
export function parseRequirements(value: unknown): Requirements {
  const o = record(value); onlyKeys(o, ["budgetMaxMinor", "minBedrooms", "localities", "possession", "requiredAmenities"]);
  const possession = o.possession ?? null;
  if (possession !== null && possession !== "ready" && possession !== "under_construction") throw new DomainError("invalid_input", "Invalid possession", "possession");
  const amenities = stringList(o.requiredAmenities ?? [], "requiredAmenities");
  if (amenities.some(a => !(AMENITIES as readonly string[]).includes(a))) throw new DomainError("invalid_input", "Unsupported amenity", "requiredAmenities");
  return {
    budgetMaxMinor: o.budgetMaxMinor == null ? null : integer(o.budgetMaxMinor, "budgetMaxMinor", 1),
    minBedrooms: o.minBedrooms == null ? null : integer(o.minBedrooms, "minBedrooms", 1, 20),
    localities: stringList(o.localities ?? [], "localities"), possession, requiredAmenities: amenities as Amenity[],
  };
}
export function parseContact(value: unknown): Contact {
  const o = record(value, "contact"); onlyKeys(o, ["name", "phone"]);
  const name = text(o.name, "name", 100);
  const raw = text(o.phone, "phone", 30);
  if (!/^[+\d ()-]+$/.test(raw)) throw new DomainError("invalid_input", "Invalid contact number", "phone");
  let phone = raw.replace(/[ ()-]/g, "");
  if (/^[6-9]\d{9}$/.test(phone)) phone = "+91" + phone;
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new DomainError("invalid_input", "Use an international number or a 10-digit Indian mobile", "phone");
  if (phone.startsWith("+91") && !/^\+91[6-9]\d{9}$/.test(phone)) throw new DomainError("invalid_input", "Invalid Indian mobile", "phone");
  return { name, phone };
}
export function parseProperty(value: unknown): Property {
  const o = record(value, "property");
  const r = parseRequirements({ possession: o.possession });
  if (!r.possession || o.currency !== "INR") throw new DomainError("invalid_input", "Property currency or possession invalid");
  const rawAmenities = record(o.amenities, "amenities"); onlyKeys(rawAmenities, AMENITIES);
  const amenities = {} as Property["amenities"];
  for (const key of AMENITIES) {
    const v = rawAmenities[key];
    if (v !== null && typeof v !== "boolean") throw new DomainError("invalid_input", `Amenity ${key} must be true, false, or explicit null`);
    amenities[key] = v;
  }
  return { id: text(o.id, "propertyId"), version: integer(o.version, "version", 1), title: text(o.title, "title"), locality: text(o.locality, "locality").toLowerCase(), priceMinor: integer(o.priceMinor, "priceMinor", 1), currency: "INR", bedrooms: integer(o.bedrooms, "bedrooms", 1, 20), possession: r.possession, amenities, updatedAt: utcDate(o.updatedAt, "updatedAt") };
}
export function parseSlot(value: unknown): Slot {
  const o = record(value, "slot");
  const startAt = utcDate(o.startAt, "startAt"), endAt = utcDate(o.endAt, "endAt");
  if (Date.parse(endAt) - Date.parse(startAt) !== 30 * 60_000 || o.timezone !== "Asia/Kolkata" || typeof o.available !== "boolean") throw new DomainError("invalid_input", "Invalid advisor slot");
  return { id: text(o.id, "slotId"), version: integer(o.version, "version", 1), advisorId: text(o.advisorId, "advisorId"), startAt, endAt, timezone: "Asia/Kolkata", available: o.available, updatedAt: utcDate(o.updatedAt) };
}

export interface ToolInputs {
  search_properties: { requirements: Requirements; budgetPhrase: string | null; authorizedChanges: string[]; changeUtterance?: string };
  get_property_details: { propertyId: string; fields: string[] };
  get_visit_slots: { propertyId: string; date: string; period: "any" | "morning" | "afternoon" };
  prepare_visit: { propertyId: string; slotId: string; contact: Contact };
  confirm_visit_proposal: { proposalId: string; proposalVersion: number; acceptance: ConfirmationObservation["acceptance"]; utterance: string };
  create_site_visit: { proposalId: string; proposalVersion: number };
  get_visit_operation_status: { operationId: string };
  request_advisor_callback: { contact: Contact; reason: string };
}
export type ToolName = keyof ToolInputs;
/** Tool arguments carry no caller-authority field. Scope comes from verified credentials. */
export function parseToolInput<N extends ToolName>(name: N, value: unknown): ToolInputs[N] {
  const o = record(value); let out: unknown;
  switch (name) {
    case "search_properties": {
      onlyKeys(o, ["requirements", "authorizedChanges", "changeUtterance"]);
      const req = record(o.requirements); onlyKeys(req, ["budget", "minBedrooms", "localities", "possession", "requiredAmenities"]);
      const { budget, ...filters } = req;
      let minor: number | null;
      try { minor = parseBudgetMinor(budget); } catch (e) { if (e instanceof BudgetParseError) throw new DomainError("invalid_input", e.message, "budget"); throw e; }
      const allowed = ["budget", "minBedrooms", "localities", "possession", "requiredAmenities"];
      const changes = o.authorizedChanges ?? [];
      if (!Array.isArray(changes) || changes.length > 5 || changes.some(v => typeof v !== "string" || !allowed.includes(v))) throw new DomainError("invalid_input", "Invalid authorized requirement changes");
      const changeUtterance = o.changeUtterance === undefined ? undefined : text(o.changeUtterance, "changeUtterance", 300);
      if (changes.length && !changeUtterance) throw new DomainError("invalid_input", "Quote the caller's permission before relaxing requirements");
      out = { requirements: parseRequirements({ ...filters, budgetMaxMinor: minor }), budgetPhrase: typeof budget === "string" ? budget.trim() : null, authorizedChanges: [...new Set(changes)], ...(changeUtterance ? { changeUtterance } : {}) }; break;
    }
    case "get_property_details": onlyKeys(o, ["propertyId", "fields"]); out = { propertyId: text(o.propertyId, "propertyId"), fields: stringList(o.fields ?? [], "fields", 10) }; break;
    case "get_visit_slots": {
      onlyKeys(o, ["propertyId", "date", "period"]);
      const period = o.period ?? "any";
      if (!["any", "morning", "afternoon"].includes(period as string)) throw new DomainError("invalid_input", "Invalid period");
      out = { propertyId: text(o.propertyId, "propertyId"), date: text(o.date, "date"), period }; break;
    }
    case "prepare_visit": onlyKeys(o, ["propertyId", "slotId", "contact"]); out = { propertyId: text(o.propertyId, "propertyId"), slotId: text(o.slotId, "slotId"), contact: parseContact(o.contact) }; break;
    case "confirm_visit_proposal": {
      onlyKeys(o, ["proposalId", "proposalVersion", "acceptance", "utterance"]);
      if (!["accepted", "rejected", "ambiguous"].includes(o.acceptance as string)) throw new DomainError("invalid_input", "Invalid acceptance");
      out = { proposalId: text(o.proposalId, "proposalId"), proposalVersion: integer(o.proposalVersion, "proposalVersion", 1), acceptance: o.acceptance, utterance: text(o.utterance, "utterance", 300) }; break;
    }
    case "create_site_visit": onlyKeys(o, ["proposalId", "proposalVersion"]); out = { proposalId: text(o.proposalId, "proposalId"), proposalVersion: integer(o.proposalVersion, "proposalVersion", 1) }; break;
    case "get_visit_operation_status": onlyKeys(o, ["operationId"]); out = { operationId: text(o.operationId, "operationId") }; break;
    case "request_advisor_callback": onlyKeys(o, ["contact", "reason"]); out = { contact: parseContact(o.contact), reason: text(o.reason, "reason", 400) }; break;
    default: throw new DomainError("invalid_input", "Unknown tool");
  }
  return out as ToolInputs[N];
}
