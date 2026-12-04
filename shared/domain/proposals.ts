import { createHash } from "node:crypto";
import { DomainError, integer, parseContact, parseRequirements, text, utcDate, type ConfirmationObservation, type Contact, type Property, type Proposal, type Slot, type VersionedRequirements } from "./contracts";
import { unmetConstraints } from "./catalog";

export function reviseRequirements(current: VersionedRequirements | null, next: unknown): { requirements: VersionedRequirements; invalidatesProposal: boolean; invalidatesSelection: boolean } {
  // Actor storage may reorder object keys. Compare both values in the parser's canonical order.
  const value = parseRequirements(next), changed = !current || JSON.stringify(parseRequirements(current.value)) !== JSON.stringify(value);
  return { requirements: { version: current ? current.version + Number(changed) : 1, value }, invalidatesProposal: changed, invalidatesSelection: changed };
}
export interface ProposalContext { requirements: VersionedRequirements; property: Property; slot: Slot; contact: Contact }
function material(context: ProposalContext) {
  return { requirementsVersion: context.requirements.version, propertyId: context.property.id, propertyVersion: context.property.version, slotId: context.slot.id, slotVersion: context.slot.version, contact: parseContact(context.contact) };
}
export function proposalHash(value: Omit<Proposal, "hash" | "confirmation">): string {
  // Explicit canonical order, independent of object insertion order in an API request.
  return createHash("sha256").update(JSON.stringify({ id: value.id, version: value.version, requirementsVersion: value.requirementsVersion, propertyId: value.propertyId, propertyVersion: value.propertyVersion, slotId: value.slotId, slotVersion: value.slotVersion, contact: { name: value.contact.name, phone: value.contact.phone }, summary: value.summary, createdAt: value.createdAt, expiresAt: value.expiresAt })).digest("hex");
}
export function prepareProposal(id: string, version: number, context: ProposalContext, now: string, ttlSeconds = 300): Proposal {
  integer(version, "version", 1); integer(context.requirements.version, "requirementsVersion", 1); integer(ttlSeconds, "ttlSeconds", 1, 1800);
  const createdAt = utcDate(now);
  if (unmetConstraints(context.property, parseRequirements(context.requirements.value)).length) throw new DomainError("no_match", "Selected property does not satisfy current requirements");
  if (!context.slot.available || Date.parse(context.slot.startAt) <= Date.parse(createdAt)) throw new DomainError("slot_unavailable", "Choose an available future slot");
  const values = material(context);
  const displayTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", dateStyle: "full", timeStyle: "short" }).format(new Date(context.slot.startAt));
  const summary = `${context.property.title}, ${context.property.locality}; ${displayTime} Asia/Kolkata; ${values.contact.name}, ${values.contact.phone}`;
  const unsigned = { id: text(id, "proposalId"), version, ...values, summary, createdAt, expiresAt: new Date(Math.min(Date.parse(createdAt) + ttlSeconds * 1000, Date.parse(context.slot.startAt))).toISOString() };
  return { ...unsigned, hash: proposalHash(unsigned), confirmation: null };
}
export function assertProposalCurrent(proposal: Proposal, context: ProposalContext, now: string): void {
  const timestamp = Date.parse(utcDate(now));
  if (timestamp >= Date.parse(proposal.expiresAt)) throw new DomainError("expired_proposal", "Proposal has expired");
  if (timestamp < Date.parse(proposal.createdAt)) throw new DomainError("stale_proposal", "Proposal creation time is in the future");
  if (!context.slot.available || Date.parse(context.slot.startAt) <= timestamp) throw new DomainError("slot_unavailable", "Slot is no longer available");
  const values = material(context);
  for (const key of ["requirementsVersion", "propertyId", "propertyVersion", "slotId", "slotVersion", "contact"] as const) {
    if (JSON.stringify(proposal[key]) !== JSON.stringify(values[key])) throw new DomainError("stale_proposal", `Proposal changed: ${key}`);
  }
  if (unmetConstraints(context.property, context.requirements.value).length) throw new DomainError("stale_proposal", "Requirements no longer satisfied");
  if (proposal.hash !== proposalHash(proposal)) throw new DomainError("stale_proposal", "Proposal integrity check failed");
}
export function confirmProposal(proposal: Proposal, context: ProposalContext, observation: ConfirmationObservation, now: string): Proposal {
  assertProposalCurrent(proposal, context, now);
  if (observation.acceptance !== "accepted" || observation.provenance !== "assistant_reported") throw new DomainError("confirmation_required", "Explicit acceptance of the current proposal is required");
  const observedAt = utcDate(observation.observedAt), timestamp = Date.parse(utcDate(now));
  if (Date.parse(observedAt) < Date.parse(proposal.createdAt) || Date.parse(observedAt) > timestamp) throw new DomainError("confirmation_required", "Confirmation does not belong to this proposal's lifetime");
  return { ...proposal, confirmation: { acceptance: "accepted", provenance: "assistant_reported", utterance: text(observation.utterance, "utterance", 300), observedAt } };
}
export function assertConfirmed(proposal: Proposal, context: ProposalContext, now: string): void {
  assertProposalCurrent(proposal, context, now);
  if (!proposal.confirmation) throw new DomainError("confirmation_required", "Confirm the current proposal first");
  // Revalidate the observation rather than treating a truthy object as authorization.
  confirmProposal(proposal, context, proposal.confirmation, now);
}
