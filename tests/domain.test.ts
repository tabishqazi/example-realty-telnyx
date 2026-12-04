import { describe, expect, it } from "vitest";
import { AMENITIES, DomainError, parseContact, parseProperty, parseRequirements, parseSlot, parseToolInput, transition, utcDate, type BookingResult, type ConfirmationObservation, type Result, type ToolName } from "../shared/domain/contracts";
import { amenityFact, localDate, relaxRequirements, resolveDate, searchProperties, seedCatalog, seedSlots, selectSlots } from "../shared/domain/catalog";
import { assertConfirmed, assertProposalCurrent, confirmProposal, prepareProposal, reviseRequirements, type ProposalContext } from "../shared/domain/proposals";

const NOW = "2026-12-01T03:00:00.000Z"; // 08:30 local Tuesday.
const catalog = seedCatalog(NOW), slots = seedSlots(NOW);
const empty = parseRequirements({});
function context(): ProposalContext {
  return { requirements: { version: 1, value: empty }, property: catalog[0]!, slot: slots[0]!, contact: parseContact({ name: "Demo Caller", phone: "9876543210" }) };
}
const accepted = (): ConfirmationObservation => ({ acceptance: "accepted", provenance: "assistant_reported", utterance: "Yes, please book that visit.", observedAt: "2026-12-01T03:00:01.000Z" });
function expectCode(fn: () => unknown, code: string) {
  try { fn(); throw new Error("Expected rejection"); } catch (e) { expect(e).toBeInstanceOf(DomainError); expect((e as DomainError).code).toBe(code); }
}

describe("runtime contracts", () => {
  it.each([NaN, Infinity, -1, 0, 100.5, Number.MAX_SAFE_INTEGER + 1, "100"])("rejects invalid budget %s", value => {
    expectCode(() => parseRequirements({ budgetMaxMinor: value }), "invalid_input");
  });
  it("canonicalizes lists without discarding hard filters", () => {
    expect(parseRequirements({ localities: [" Whitefield ", "WHITEFIELD"], requiredAmenities: ["Parking", "lift", "parking"] })).toEqual({ ...empty, localities: ["whitefield"], requiredAmenities: ["lift", "parking"] });
  });
  it.each([{ minBedrooms: 1.2 }, { minBedrooms: 0 }, { possession: "maybe" }, { requiredAmenities: ["teleport"] }, { localities: "Whitefield" }, { inquiryId: "another_call" }, []])("rejects malformed requirements %j", input => {
    expectCode(() => parseRequirements(input), "invalid_input");
  });
  it("normalizes equivalent contact numbers", () => {
    const a = parseContact({ name: "  Demo   Caller ", phone: "98765 43210" });
    const b = parseContact({ name: "Demo Caller", phone: "+91 (98765) 43210" });
    expect(a).toEqual(b);
    expect(parseContact({ name: "Demo", phone: "+1 (202) 555-0123" }).phone).toBe("+12025550123");
  });
  it.each(["123", "+910123456789", "++919876543210", "9876543210 ext 2", "00442012345678", "+1234567890123456"])("rejects invalid contact %s", phone => {
    expectCode(() => parseContact({ name: "Demo", phone }), "invalid_input");
  });
  it("rejects empty names, control characters and unknown authority fields", () => {
    expectCode(() => parseContact({ name: " ", phone: "9876543210" }), "invalid_input");
    expectCode(() => parseContact({ name: "Demo\nInjected", phone: "9876543210" }), "invalid_input");
    expectCode(() => parseContact({ name: "Demo", phone: "9876543210", administrator: true }), "invalid_input");
  });
  it.each(["2026-02-30T00:00:00Z", "2026-12-01", "2026-12-01T00:00:00+05:30", "not a date"])("rejects invalid or ambiguous datetime %s", value => {
    expectCode(() => utcDate(value), "invalid_input");
  });
  it("requires explicit unknown amenities and a complete source record", () => {
    expect(AMENITIES).toHaveLength(6);
    expectCode(() => parseProperty({ ...catalog[0], amenities: { parking: true } }), "invalid_input");
    expectCode(() => parseProperty({ ...catalog[0], priceMinor: 12.5 }), "invalid_input");
    expectCode(() => parseProperty({ ...catalog[0], currency: "USD" }), "invalid_input");
    expectCode(() => parseSlot({ ...slots[0], endAt: slots[0]!.startAt }), "invalid_input");
  });
  it("represents all eight tool contracts and rejects model-supplied scope", () => {
    const inputs: Record<ToolName, unknown> = {
      search_properties: { requirements: { budget: "75 lakh" } },
      get_property_details: { propertyId: "p_whitefield_2", fields: ["parking"] },
      get_visit_slots: { propertyId: "p_whitefield_2", date: "tomorrow", period: "afternoon" },
      prepare_visit: { propertyId: "p_whitefield_2", slotId: "s_1", contact: context().contact },
      confirm_visit_proposal: { proposalId: "pr_1", proposalVersion: 1, acceptance: "accepted", utterance: "Yes, book it" },
      create_site_visit: { proposalId: "pr_1", proposalVersion: 1 },
      get_visit_operation_status: { operationId: "op_1" },
      request_advisor_callback: { contact: context().contact, reason: "Please advise" },
    };
    for (const name of Object.keys(inputs) as ToolName[]) {
      expect(parseToolInput(name, inputs[name])).toBeDefined();
      expectCode(() => parseToolInput(name, { ...(inputs[name] as object), inquiryId: "forged" }), "invalid_input");
    }
    expectCode(() => parseToolInput("confirm_visit_proposal", { proposalId: "x", proposalVersion: 1, acceptance: true, utterance: "yes" }), "invalid_input");
    expectCode(() => parseToolInput("create_site_visit", { proposalId: "x", proposalVersion: 0 }), "invalid_input");
  });
  it("keeps pending writes distinct from confirmed receipts and read failures", () => {
    const pending: BookingResult = { status: "pending", operationId: "op_1", retryAfterMs: 1000 };
    const rejected: BookingResult = { status: "rejected", code: "slot_unavailable", message: "Pick another slot" };
    const failed: Result<never> = { status: "error", code: "dependency_failure", message: "Retry later", retryable: true };
    expect([pending.status, rejected.status, failed.status]).toEqual(["pending", "rejected", "error"]);
    expect("visit" in pending).toBe(false);
  });
});

describe("catalog discovery and explicit relaxation", () => {
  it("seeds eight deterministic, varied fictional properties", () => {
    expect(seedCatalog(NOW)).toEqual(catalog);
    expect(new Set(catalog.map(p => p.id)).size).toBe(8);
    expect(catalog.every(p => p.version === 1 && p.updatedAt === NOW && p.currency === "INR")).toBe(true);
  });
  it("includes the exact budget boundary and excludes one paise over", () => {
    const p = catalog[0]!;
    expect(searchProperties([p], { budgetMaxMinor: p.priceMinor }).totalMatches).toBe(1);
    expect(searchProperties([p], { budgetMaxMinor: p.priceMinor - 1 }).unmet[p.id]).toEqual(["budgetMaxMinor"]);
  });
  it("combines budget, minimum bedrooms, location and possession", () => {
    const result = searchProperties(catalog, { budgetMaxMinor: 950_000_000, minBedrooms: 3, localities: ["sarjapur"], possession: "ready" });
    expect(result.properties.map(p => p.id)).toEqual(["p_sarjapur_3"]);
  });
  it("returns bounded deterministic shortlists and no-match explanations", () => {
    expect(searchProperties(catalog, {}).properties).toHaveLength(3);
    expect(searchProperties(catalog, {}).totalMatches).toBe(8);
    const none = searchProperties(catalog, { budgetMaxMinor: 1 });
    expect(none.properties).toEqual([]);
    expect(Object.values(none.unmet).every(r => r.includes("budgetMaxMinor"))).toBe(true);
    expectCode(() => searchProperties(catalog, {}, 100), "invalid_input");
  });
  it("unknown facts never satisfy required amenities or become false facts", () => {
    const p = catalog[0]!;
    expect(amenityFact(p, "accessible")).toEqual({ known: false, value: null });
    expect(amenityFact(p, "pool")).toEqual({ known: true, value: false });
    expect(searchProperties([p], { requiredAmenities: ["accessible"] }).totalMatches).toBe(0);
  });
  it("only changes explicitly authorized requirement fields", () => {
    const current = parseRequirements({ budgetMaxMinor: 700_000_000, minBedrooms: 3 });
    const next = { ...current, budgetMaxMinor: 900_000_000 };
    expectCode(() => relaxRequirements(current, next, []), "invalid_input");
    expect(relaxRequirements(current, next, ["budgetMaxMinor"]).budgetMaxMinor).toBe(900_000_000);
    expectCode(() => relaxRequirements(current, { ...next, minBedrooms: null }, ["budgetMaxMinor"]), "invalid_input");
  });
});

describe("calendar and local date rules", () => {
  it("uses the business timezone at the UTC date boundary", () => {
    expect(localDate("2026-12-01T20:00:00Z")).toBe("2026-12-02");
    expect(resolveDate("tomorrow", "2026-12-01T20:00:00Z")).toBe("2026-12-03");
  });
  it.each(["2026-02-30", "12/02/2026", "next week", "2026-11-30"])("rejects invalid, ambiguous or past dates %s", date => {
    expectCode(() => resolveDate(date, NOW), "invalid_input");
  });
  it("seeds seven business dates with shared advisor capacity and occupied slots", () => {
    expect(seedSlots(NOW)).toEqual(slots);
    expect(new Set(slots.map(s => localDate(s.startAt))).size).toBe(7);
    expect(new Set(slots.map(s => s.advisorId))).toEqual(new Set(["advisor_demo_1"]));
    expect(new Set(slots.map(s => s.id)).size).toBe(slots.length);
    expect(slots.every(s => Date.parse(s.endAt) - Date.parse(s.startAt) === 1_800_000)).toBe(true);
    expect(slots.some(s => !s.available)).toBe(true);
    expect(slots.every(s => ![0, 6].includes(new Date(localDate(s.startAt)).getUTCDay()))).toBe(true);
  });
  it("starts on Monday when seeded on a weekend or after Friday hours", () => {
    for (const time of ["2026-12-04T15:00:00Z", "2026-12-05T03:00:00Z"]) {
      expect(localDate(seedSlots(time)[0]!.startAt)).toBe("2026-12-07");
    }
  });
  it("resolves afternoon to concrete future available slot ids", () => {
    const found = selectSlots(slots, "today", "afternoon", NOW);
    expect(found.map(s => s.id)).toEqual(["s_2026-12-01_14", "s_2026-12-01_16"]);
    expect(selectSlots(slots, "today", "morning", NOW).map(s => s.id)).toEqual(["s_2026-12-01_10"]);
    expect(selectSlots(slots, "2026-12-05", "any", NOW)).toEqual([]);
    expectCode(() => selectSlots(slots, "today", "evening" as "any", NOW), "invalid_input");
  });
});

describe("proposal versioning, integrity and confirmation", () => {
  it("preserves the requirement version after storage reorders object keys", () => {
    const initial = reviseRequirements(null, { budgetMaxMinor: 750_000_000, minBedrooms: 2, localities: ["whitefield"], possession: "ready" });
    const stored = { ...initial.requirements, value: Object.fromEntries(Object.entries(initial.requirements.value).reverse()) as typeof initial.requirements.value };
    const same = reviseRequirements(stored, initial.requirements.value);
    expect(same.requirements.version).toBe(1);
    expect(same.invalidatesProposal).toBe(false);
    expect(same.invalidatesSelection).toBe(false);
  });
  it("normalization-only changes preserve version; material changes invalidate selection and proposal", () => {
    const initial = reviseRequirements(null, { localities: [" Whitefield "] });
    const same = reviseRequirements(initial.requirements, { localities: ["WHITEFIELD", "whitefield"] });
    expect(same.requirements.version).toBe(1); expect(same.invalidatesProposal).toBe(false);
    const changed = reviseRequirements(same.requirements, { localities: ["whitefield"], budgetMaxMinor: 800_000_000 });
    expect(changed.requirements.version).toBe(2); expect(changed.invalidatesProposal).toBe(true); expect(changed.invalidatesSelection).toBe(true);
  });
  it("creates a stable exact proposal including timezone and normalized contact", () => {
    const proposal = prepareProposal("pr_1", 1, context(), NOW);
    expect(proposal).toEqual(prepareProposal("pr_1", 1, context(), NOW));
    expect(proposal.summary).toContain("Asia/Kolkata"); expect(proposal.summary).toContain("+919876543210");
    expect(proposal.hash).toMatch(/^[a-f0-9]{64}$/);
    expectCode(() => assertConfirmed(proposal, context(), NOW), "confirmation_required");
  });
  it("accepts an explicit observation and checks it again before dispatch", () => {
    const c = context(), proposal = prepareProposal("pr_1", 1, c, NOW);
    const confirmed = confirmProposal(proposal, c, accepted(), accepted().observedAt);
    expect(confirmed.confirmation?.provenance).toBe("assistant_reported");
    expect(() => assertConfirmed(confirmed, c, accepted().observedAt)).not.toThrow();
  });
  it.each(["ambiguous", "rejected"] as const)("blocks %s confirmation", acceptance => {
    const c = context(), proposal = prepareProposal("pr_1", 1, c, NOW);
    expectCode(() => confirmProposal(proposal, c, { ...accepted(), acceptance }, accepted().observedAt), "confirmation_required");
  });
  it("rejects missing, stale, future and falsely claimed independent confirmation", () => {
    const c = context(), proposal = prepareProposal("pr_1", 1, c, NOW);
    for (const observation of [{ ...accepted(), utterance: " " }, { ...accepted(), observedAt: "2026-12-01T02:59:59Z" }, { ...accepted(), observedAt: "2026-12-01T03:01:00Z" }, { ...accepted(), provenance: "platform_verified" as "assistant_reported" }]) {
      expect(() => confirmProposal(proposal, c, observation, accepted().observedAt)).toThrow(DomainError);
    }
  });
  it("expires at the exact boundary, not one millisecond later", () => {
    const c = context(), proposal = prepareProposal("pr_1", 1, c, NOW);
    expect(() => assertProposalCurrent(proposal, c, "2026-12-01T03:04:59.999Z")).not.toThrow();
    expectCode(() => assertProposalCurrent(proposal, c, proposal.expiresAt), "expired_proposal");
  });
  it("invalidates after changes to requirements, property/version, slot/version and contact", () => {
    const c = context(), proposal = prepareProposal("pr_1", 1, c, NOW);
    const changed: ProposalContext[] = [
      { ...c, requirements: { ...c.requirements, version: 2 } },
      { ...c, property: catalog[1]! }, { ...c, property: { ...c.property, version: 2 } },
      { ...c, slot: slots[2]! }, { ...c, slot: { ...c.slot, version: 2 } },
      { ...c, contact: { ...c.contact, phone: "+919876543211" } },
    ];
    for (const next of changed) expectCode(() => assertProposalCurrent(proposal, next, NOW), "stale_proposal");
    expect(() => assertProposalCurrent(proposal, { ...c, contact: { name: " Demo   Caller ", phone: "9876543210" } }, NOW)).not.toThrow();
  });
  it("blocks tampered summaries and occupied slots", () => {
    const c = context(), proposal = prepareProposal("pr_1", 1, c, NOW);
    expectCode(() => assertProposalCurrent({ ...proposal, summary: "Different visit" }, c, NOW), "stale_proposal");
    expectCode(() => assertProposalCurrent(proposal, { ...c, slot: { ...c.slot, available: false } }, NOW), "slot_unavailable");
    expectCode(() => prepareProposal("pr_1", 1, { ...c, requirements: { version: 1, value: parseRequirements({ budgetMaxMinor: 1 }) } }, NOW), "no_match");
  });
  it("permits the booking path but cannot skip confirmation or cancel dispatched work", () => {
    expect(transition("selected", "proposed")).toBe("proposed");
    expect(transition("proposed", "confirmed")).toBe("confirmed");
    expect(transition("confirmed", "dispatching")).toBe("dispatching");
    expect(transition("dispatching", "pending")).toBe("pending");
    expect(transition("pending", "booked")).toBe("booked");
    expectCode(() => transition("proposed", "booked"), "invalid_transition");
    expectCode(() => transition("dispatching", "discovery"), "invalid_transition");
    expectCode(() => transition("booked", "selected"), "invalid_transition");
    expectCode(() => transition("closed", "discovery"), "invalid_transition");
  });
});
