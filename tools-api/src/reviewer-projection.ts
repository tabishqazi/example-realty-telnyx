// Phase 6 reviewer projections. Pure functions only: no environment, no
// network, no secrets. Every public function takes an untrusted value (from
// the authoritative CRM snapshot or an InquiryActor getDomain() read) and
// returns an allowlisted, contact-masked view, or throws ReviewerShapeError on
// a structural failure so the handler can return an explicit 502.
//
// Security posture: caller names and phone numbers are always projected as
// masked contacts. Proposal confirmation utterances, callback reasons,
// proposal hashes and booking request hashes are never returned. Criteria
// copied from inquiry audit events keeps only requirements, requirements
// version and authorization provenance.

const AMENITY_KEYS = ["parking", "lift", "power_backup", "gym", "pool", "accessible"] as const;
type AmenityKey = (typeof AMENITY_KEYS)[number];

export class ReviewerShapeError extends Error {
  constructor(public readonly detail: string) {
    super("unexpected CRM record shape");
    this.name = "ReviewerShapeError";
  }
}

export interface MaskedContact {
  name: string;
  phone: string;
}

export interface PropertyView {
  id: string;
  version: number;
  title: string;
  locality: string;
  priceMinor: number;
  currency: string;
  bedrooms: number;
  possession: string;
  amenities: Record<AmenityKey, boolean | null>;
  updatedAt: string;
}

export interface SlotView {
  id: string;
  version: number;
  advisorId: string;
  startAt: string;
  endAt: string;
  timezone: string;
  available: boolean;
  updatedAt: string;
}

export interface VisitView {
  id: string;
  operationId: string;
  propertyId: string;
  slotId: string;
  advisorId: string;
  createdAt: string;
  contact: MaskedContact;
}

export interface CallbackView {
  id: string;
  operationId: string;
  createdAt: string;
  relatedVisitId: string | null;
  contact: MaskedContact;
}

export interface SnapshotView {
  schema: number;
  epoch: string;
  properties: PropertyView[];
  slots: SlotView[];
  visits: VisitView[];
  callbacks: CallbackView[];
}

export interface CrmStatusView {
  agency: string | null;
  legacyVisitCount: number;
  canonicalVisits: number;
  callbacks: number;
  epoch: string | null;
}

export interface RequirementsView {
  budgetMaxMinor: number | null;
  minBedrooms: number | null;
  localities: string[];
  possession: "ready" | "under_construction" | null;
  requiredAmenities: string[];
}

export interface ProposalView {
  id: string;
  version: number;
  requirementsVersion: number;
  propertyId: string;
  propertyVersion: number;
  slotId: string;
  slotVersion: number;
  createdAt: string;
  expiresAt: string;
  confirmation: {
    acceptance: string;
    provenance: string;
    observedAt: string | null;
  } | null;
}

export interface OperationView {
  id: string;
  state: string;
  attempts: number;
  recovery?: { state: "scheduled" | "operator_review" | "completed"; attempts: number; nextAt: number | null } | null;
  receipt: {
    id: string;
    propertyId: string;
    slotId: string;
    advisorId: string;
    createdAt: string;
  } | null;
  result: {
    status: string;
    code?: string;
    message?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    operationId?: string;
  } | null;
}

export interface CallbackOperationView {
  id: string;
  relatedVisitId: string | null;
  acknowledged: boolean;
  recovery?: { state: "scheduled" | "operator_review" | "completed"; attempts: number; nextAt: number | null } | null;
}

/** Safe archive/retention and callback maintenance projection for the Audit page. */
export interface MaintenanceView {
  archive: {
    enabled: boolean;
    cursor: number;
    highWaterSeq: number;
    hasPending: boolean;
    phase: string;
    terminal: boolean;
    operatorReview: boolean;
    lastManifestCommitted: boolean;
    nextAt: number | null;
  };
  retention: {
    available: boolean;
    prunedThroughSeq: number | null;
    prunedCount: number;
    nextDueAt: number | null;
  };
  callbacks: { pending: number; completed: number; operatorReview: number; autoRecovery: boolean };
}

export interface AuditView {
  seq: number;
  at: number;
  source: string;
  purpose: string;
  outcome: string;
  detail: string;
  records?: Array<{ id: string; version: number; fields: string[] }>;
  fieldsRetrieved?: string[];
  fieldsExposed?: string[];
  operationId?: string;
  criteria?: {
    requirementsVersion?: number;
    requirements?: RequirementsView;
    authorizationProvenance?: string;
  };
}

export interface InquiryView {
  inquiry: {
    inquiryId: string;
    initialized: boolean;
    stage: string;
    proposalVersion: number;
    accessCount: number;
    lastToolName: string | null;
    lastToolAt: number | null;
    bookingEnabled: boolean;
    channel: string | null;
  };
  requirements: { version: number; value: RequirementsView } | null;
  proposal: ProposalView | null;
  operations: OperationView[];
  callbacks: CallbackOperationView[];
  audit: AuditView[];
  maintenance?: MaintenanceView | null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function asInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}
function asNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function asBoolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
function asStringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null;
}
function reqString(value: unknown, field: string): string {
  const result = asString(value);
  if (result === null) throw new ReviewerShapeError(field);
  return result;
}
function reqInteger(value: unknown, field: string, min = -Number.MAX_SAFE_INTEGER): number {
  const result = asInteger(value);
  if (result === null || result < min) throw new ReviewerShapeError(field);
  return result;
}
function optString(value: unknown): string | null {
  return asString(value);
}

/** Caller name is reduced to its first character; phone to its last four digits. */
export function maskContact(source: unknown): MaskedContact {
  const object = asObject(source);
  const rawName = object ? object.name : null;
  const trimmed = typeof rawName === "string" ? rawName.trim() : "";
  const initial = Array.from(trimmed)[0];
  const name = initial ? initial + "." : "unknown";
  const rawPhone = object ? object.phone : null;
  const digits = typeof rawPhone === "string" ? rawPhone.replace(/\D/g, "") : "";
  const phone = digits.length >= 4 ? "****" + digits.slice(-4) : "****";
  return { name, phone };
}

function projectRequirementsValue(value: unknown): RequirementsView | null {
  const object = asObject(value);
  if (!object) return null;
  const localities = asStringArray(object.localities);
  const requiredAmenities = asStringArray(object.requiredAmenities);
  if (localities === null || requiredAmenities === null) return null;
  const possession =
    object.possession === null || object.possession === "ready" || object.possession === "under_construction"
      ? (object.possession as "ready" | "under_construction" | null)
      : null;
  const budgetMaxMinor = asInteger(object.budgetMaxMinor);
  const minBedrooms = asInteger(object.minBedrooms);
  return {
    budgetMaxMinor: object.budgetMaxMinor === null ? null : budgetMaxMinor,
    minBedrooms: object.minBedrooms === null ? null : minBedrooms,
    localities,
    possession,
    requiredAmenities,
  };
}

export function projectProperty(raw: unknown): PropertyView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("property");
  const amenitiesSource = asObject(object.amenities) ?? {};
  const amenities = {} as Record<AmenityKey, boolean | null>;
  for (const key of AMENITY_KEYS) {
    const value = amenitiesSource[key];
    amenities[key] = asBoolOrNull(value);
  }
  return {
    id: reqString(object.id, "property.id"),
    version: reqInteger(object.version, "property.version", 1),
    title: reqString(object.title, "property.title"),
    locality: reqString(object.locality, "property.locality"),
    priceMinor: reqInteger(object.priceMinor, "property.priceMinor", 1),
    currency: reqString(object.currency, "property.currency"),
    bedrooms: reqInteger(object.bedrooms, "property.bedrooms", 1),
    possession: reqString(object.possession, "property.possession"),
    amenities,
    updatedAt: reqString(object.updatedAt, "property.updatedAt"),
  };
}

export function projectSlot(raw: unknown): SlotView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("slot");
  if (typeof object.available !== "boolean") throw new ReviewerShapeError("slot.available");
  return {
    id: reqString(object.id, "slot.id"),
    version: reqInteger(object.version, "slot.version", 1),
    advisorId: reqString(object.advisorId, "slot.advisorId"),
    startAt: reqString(object.startAt, "slot.startAt"),
    endAt: reqString(object.endAt, "slot.endAt"),
    timezone: reqString(object.timezone, "slot.timezone"),
    available: object.available,
    updatedAt: reqString(object.updatedAt, "slot.updatedAt"),
  };
}

export function projectVisit(raw: unknown): VisitView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("visit");
  return {
    id: reqString(object.id, "visit.id"),
    operationId: reqString(object.operationId, "visit.operationId"),
    propertyId: reqString(object.propertyId, "visit.propertyId"),
    slotId: reqString(object.slotId, "visit.slotId"),
    advisorId: reqString(object.advisorId, "visit.advisorId"),
    createdAt: reqString(object.createdAt, "visit.createdAt"),
    contact: maskContact(object.contact),
  };
}

export function projectCallback(raw: unknown): CallbackView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("callback");
  const relatedVisitId = optString(object.relatedVisitId);
  return {
    id: reqString(object.id, "callback.id"),
    operationId: reqString(object.operationId, "callback.operationId"),
    createdAt: reqString(object.createdAt, "callback.createdAt"),
    relatedVisitId,
    contact: maskContact(object.contact),
  };
}

export function projectSnapshot(raw: unknown): SnapshotView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("snapshot");
  if (!Array.isArray(object.properties) || !Array.isArray(object.slots) || !Array.isArray(object.visits) || !Array.isArray(object.callbacks)) {
    throw new ReviewerShapeError("snapshot.collections");
  }
  return {
    schema: reqInteger(object.schema, "snapshot.schema"),
    epoch: reqString(object.epoch, "snapshot.epoch"),
    properties: object.properties.map(projectProperty),
    slots: object.slots.map(projectSlot),
    visits: object.visits.map(projectVisit),
    callbacks: object.callbacks.map(projectCallback),
  };
}

export function projectCrmStatus(raw: unknown): CrmStatusView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("status");
  const legacyVisitCount = asInteger(object.visits);
  const canonicalVisits = asInteger(object.canonicalVisits);
  const callbacks = asInteger(object.callbacks);
  if (legacyVisitCount === null) throw new ReviewerShapeError("status.visits");
  if (canonicalVisits === null) throw new ReviewerShapeError("status.canonicalVisits");
  if (callbacks === null) throw new ReviewerShapeError("status.callbacks");
  return {
    agency: optString(object.agency),
    legacyVisitCount: Math.max(0, legacyVisitCount - canonicalVisits),
    canonicalVisits,
    callbacks,
    epoch: optString(object.epoch),
  };
}

function projectConfirmation(value: unknown): ProposalView["confirmation"] {
  const object = asObject(value);
  if (!object) return null;
  return {
    acceptance: typeof object.acceptance === "string" ? object.acceptance : "unknown",
    provenance: typeof object.provenance === "string" ? object.provenance : "unknown",
    observedAt: optString(object.observedAt),
  };
}

export function projectProposal(raw: unknown): ProposalView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("proposal");
  return {
    id: reqString(object.id, "proposal.id"),
    version: reqInteger(object.version, "proposal.version", 1),
    requirementsVersion: reqInteger(object.requirementsVersion, "proposal.requirementsVersion", 1),
    propertyId: reqString(object.propertyId, "proposal.propertyId"),
    propertyVersion: reqInteger(object.propertyVersion, "proposal.propertyVersion", 1),
    slotId: reqString(object.slotId, "proposal.slotId"),
    slotVersion: reqInteger(object.slotVersion, "proposal.slotVersion", 1),
    createdAt: reqString(object.createdAt, "proposal.createdAt"),
    expiresAt: reqString(object.expiresAt, "proposal.expiresAt"),
    confirmation: projectConfirmation(object.confirmation),
  };
}

function projectOperationResult(raw: unknown): OperationView["result"] {
  const object = asObject(raw);
  if (!object) return null;
  const status = typeof object.status === "string" ? object.status : "unknown";
  const result: NonNullable<OperationView["result"]> = { status };
  if (typeof object.code === "string") result.code = object.code;
  if (typeof object.message === "string") result.message = object.message;
  if (typeof object.retryable === "boolean") result.retryable = object.retryable;
  if (asInteger(object.retryAfterMs) !== null) result.retryAfterMs = asInteger(object.retryAfterMs)!;
  if (typeof object.operationId === "string") result.operationId = object.operationId;
  return result;
}

function projectReceipt(raw: unknown): OperationView["receipt"] {
  const object = asObject(raw);
  if (!object) return null;
  return {
    id: reqString(object.id, "visit.id"),
    propertyId: reqString(object.propertyId, "visit.propertyId"),
    slotId: reqString(object.slotId, "visit.slotId"),
    advisorId: reqString(object.advisorId, "visit.advisorId"),
    createdAt: reqString(object.createdAt, "visit.createdAt"),
  };
}

export function projectOperation(raw: unknown): OperationView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("operation");
  const requestObject = asObject(object.request);
  const id = reqString(requestObject?.operationId, "operation.operationId");
  const result = projectOperationResult(object.result);
  return {
    id,
    state: typeof object.state === "string" ? object.state : "unknown",
    attempts: asInteger(object.attempts) ?? 0,
    recovery: projectRecovery(object.recovery),
    receipt: result && result.status === "confirmed" ? projectReceipt(asObject(object.result)?.visit) : null,
    result,
  };
}

function projectRecovery(raw: unknown): OperationView["recovery"] {
  const object = asObject(raw);
  if (!object || typeof object.terminal !== "boolean" || asInteger(object.attempts) === null) return null;
  return { state: object.lastClassification === "operator_review" ? "operator_review" : object.terminal ? "completed" : "scheduled", attempts: Math.max(0, asInteger(object.attempts)!), nextAt: object.terminal ? null : asInteger(object.nextAt) };
}

export function projectCallbackOperation(raw: unknown): CallbackOperationView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("callback_operation");
  const recovery = projectCallbackRecovery(object.recovery);
  return {
    id: reqString(object.id, "callback_operation.id"),
    relatedVisitId: optString(object.relatedVisitId),
    acknowledged: object.result != null,
    recovery,
  };
}

function projectCallbackRecovery(raw: unknown): CallbackOperationView["recovery"] {
  const object = asObject(raw);
  if (!object || typeof object.terminal !== "boolean" || asInteger(object.attempts) === null) return null;
  const state = object.lastClassification === "operator_review" ? "operator_review" : object.terminal ? "completed" : "scheduled";
  return { state, attempts: Math.max(0, asInteger(object.attempts)!), nextAt: object.terminal ? null : asInteger(object.nextAt) };
}

const REVIEWER_ARCHIVE_PHASES: ReadonlySet<string> = new Set(["idle", "put_batch", "verify_batch", "put_manifest", "verify_manifest", "commit_cursor"]);

function projectMaintenance(raw: unknown, callbacksRaw?: unknown): MaintenanceView | null {
  const object = asObject(raw);
  if (!object) return null;
  const retry = asObject(object.archiveRetry);
  const pendingObj = asObject(object.archivePending);
  const rawPhase = pendingObj ? (asString(pendingObj.phase) ?? "idle") : "idle";
  const phase = REVIEWER_ARCHIVE_PHASES.has(rawPhase) ? rawPhase : "idle";
  const terminal = retry?.terminal === true;
  // Compute real callback counts from the stored callbacks object, not hardcoded zeros.
  const callbacksObj = asObject(callbacksRaw) ?? {};
  const callbackValues = Object.values(callbacksObj).map((v) => asObject(v));
  const cbPending = callbackValues.filter((cb) => cb && cb.acknowledged !== true && asObject(cb.result) === null).length;
  let cbCompleted = 0;
  let cbOperatorReview = 0;
  for (const cb of callbackValues) {
    if (!cb) continue;
    if (asObject(cb.result) !== null) cbCompleted++;
    const cbRetry = asObject(cb.recovery);
    if (cbRetry && asString(cbRetry.lastClassification) === "operator_review") cbOperatorReview++;
  }
  return {
    archive: {
      enabled: true,
      cursor: asNonNegInt(object.archiveCursor) ?? 0,
      highWaterSeq: asNonNegInt(object.auditHighWaterSeq) ?? 0,
      hasPending: Boolean(pendingObj),
      phase,
      terminal,
      operatorReview: object.archiveOperatorReview === true,
      lastManifestCommitted: asString(object.archiveLastManifestKey) !== null,
      nextAt: retry && !terminal ? asNonNegInt(retry?.nextAt) : null,
    },
    retention: {
      available: true,
      prunedThroughSeq: asNonNegInt(asObject(object.retention)?.prunedThroughSeq),
      prunedCount: asNonNegInt(asObject(object.retention)?.prunedCount) ?? 0,
      nextDueAt: asNonNegInt(asObject(object.retention)?.nextDueAt),
    },
    callbacks: { pending: cbPending, completed: cbCompleted, operatorReview: cbOperatorReview, autoRecovery: true },
  };
}

function projectRecords(value: unknown): NonNullable<AuditView["records"]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const records: NonNullable<AuditView["records"]> = [];
  for (const item of value) {
    const object = asObject(item);
    if (!object) return undefined;
    const id = asString(object.id);
    const version = asInteger(object.version);
    const fields = asStringArray(object.fields);
    if (id === null || version === null || fields === null) return undefined;
    records.push({ id, version, fields });
  }
  return records;
}

function projectCriteria(value: unknown): AuditView["criteria"] {
  const object = asObject(value);
  if (!object) return undefined;
  const view: NonNullable<AuditView["criteria"]> = {};
  if (asInteger(object.requirementsVersion) !== null) {
    view.requirementsVersion = asInteger(object.requirementsVersion)!;
  }
  const requirements = projectRequirementsValue(object.requirements);
  if (requirements) view.requirements = requirements;
  if (typeof object.authorizationProvenance === "string") {
    view.authorizationProvenance = object.authorizationProvenance;
  }
  return Object.keys(view).length ? view : undefined;
}

export function projectAuditEvent(raw: unknown): AuditView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("audit");
  const view: AuditView = {
    seq: reqInteger(object.seq, "audit.seq"),
    at: reqInteger(object.at, "audit.at"),
    source: reqString(object.source, "audit.source"),
    purpose: reqString(object.purpose, "audit.purpose"),
    outcome: reqString(object.outcome, "audit.outcome"),
    detail: reqString(object.detail, "audit.detail"),
  };
  const records = projectRecords(object.records);
  if (records) view.records = records;
  const fieldsRetrieved = asStringArray(object.fieldsRetrieved);
  if (fieldsRetrieved) view.fieldsRetrieved = fieldsRetrieved;
  const fieldsExposed = asStringArray(object.fieldsExposed);
  if (fieldsExposed) view.fieldsExposed = fieldsExposed;
  if (typeof object.operationId === "string") view.operationId = object.operationId;
  const criteria = projectCriteria(object.criteria);
  if (criteria) view.criteria = criteria;
  return view;
}

export function projectInquiry(raw: unknown): InquiryView {
  const object = asObject(raw);
  if (!object) throw new ReviewerShapeError("inquiry");
  const binding = asObject(object.binding);
  const inquiryId = reqString(object.inquiryId, "inquiry.inquiryId");
  const requirementsRaw = asObject(object.requirements);
  let requirements: InquiryView["requirements"] = null;
  if (requirementsRaw) {
    const version = asInteger(requirementsRaw.version);
    const value = projectRequirementsValue(requirementsRaw.value);
    if (version !== null && value) requirements = { version, value };
  }
  let proposal: ProposalView | null = null;
  if (asObject(object.proposal)) {
    try {
      proposal = projectProposal(object.proposal);
    } catch {
      proposal = null;
    }
  }
  const operationsRaw = Object.values(asObject(object.operations) ?? {});
  const operations: OperationView[] = [];
  for (const item of operationsRaw) {
    try {
      operations.push(projectOperation(item));
    } catch {
      operations.push({ id: "unavailable", state: "unknown", attempts: 0, receipt: null, result: null });
    }
  }
  const callbacksRaw = Object.values(asObject(object.callbacks) ?? {});
  const callbacks: CallbackOperationView[] = [];
  for (const item of callbacksRaw) {
    try {
      callbacks.push(projectCallbackOperation(item));
    } catch {
      callbacks.push({ id: "unavailable", relatedVisitId: null, acknowledged: false });
    }
  }
  const auditRaw = Array.isArray(object.audit) ? object.audit : [];
  const audit: AuditView[] = [];
  for (const item of auditRaw) audit.push(projectAuditEvent(item));
  const accessCount = asInteger(object.accessCount) ?? 0;
  const lastToolAt = asInteger(object.lastToolAt);
  const maintenance = projectMaintenance(object.maintenance, object.callbacks);
  return {
    inquiry: {
      inquiryId,
      initialized: object.initialized === true,
      stage: typeof object.stage === "string" ? object.stage : "unknown",
      proposalVersion: asInteger(object.proposalVersion) ?? 0,
      accessCount,
      lastToolName: optString(object.lastToolName),
      lastToolAt,
      bookingEnabled: binding ? binding.bookingEnabled === true : false,
      channel: binding ? optString(binding.channel) : null,
    },
    requirements,
    proposal,
    operations,
    callbacks,
    audit,
    maintenance,
  };
}
