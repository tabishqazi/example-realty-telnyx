import { describe, expect, it } from "vitest";
import { applyAction, assertScope, newInquiry, type InquiryState } from "../shared/inquiry-state";
import { ASSISTANT_ID, MCP_AUDIENCE } from "../shared/platform";
import { seedCatalog, seedSlots } from "../shared/domain/catalog";
import { parseRequirements, type Proposal } from "../shared/domain/contracts";
import type { McpCredentialPayload } from "../shared/types";
import { bookVisit, newCrmState } from "../shared/domain/crm";
import type { InquiryOperation } from "../shared/inquiry-state";
import { encode } from "../tools-api/node_modules/@telnyx/edge-runtime/dist/codec";
const NOW = "2026-12-01T03:00:00.000Z", LATER = "2026-12-01T03:00:01.000Z";
const properties = seedCatalog(NOW), slots = seedSlots(NOW).filter(s => s.available);
const contact = { name: "Synthetic Caller", phone: "+12025550123" };
function state(): InquiryState {
  return newInquiry({ initialized: true, inquiryId: "i_unit", binding: { inquiryId: "i_unit", assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "unit_call", channel: "phone_call", bookingEnabled: true, createdAt: Date.parse(NOW) / 1000 } });
}
function scope(): McpCredentialPayload { return { v: 1, iid: "i_unit", aid: ASSISTANT_ID, aud: MCP_AUDIENCE, cid: "unit_call", agt: "+13642195149", be: true, iat: 1, exp: 2 }; }
function prepared() {
  const s = state(), p = properties[0]!, slot = slots[0]!;
  applyAction(s, "requirements", { requirements: {} }, NOW);
  applyAction(s, "search_result", { version: 1, properties: [p] }, NOW);
  applyAction(s, "slots_result", { property: p, slots: [slot] }, NOW);
  const proposal = applyAction(s, "prepare", { property: p, slot, contact }, NOW) as Proposal;
  return { s, p, slot, proposal };
}
function accepted() {
  const c = prepared();
  applyAction(c.s, "confirm", { proposalId: c.proposal.id, proposalVersion: c.proposal.version, acceptance: "accepted", utterance: "Yes, book that visit" }, LATER);
  return c;
}
describe("call scope and inquiry state", () => {
  it("rejects cross-call, cross-assistant, wrong-audience and uninitialized access", () => {
    expect(() => assertScope(state(), scope())).not.toThrow();
    for (const patch of [{ iid: "i_other" }, { cid: "other_call" }, { aid: "other_assistant" }, { aud: "other_app" }, { agt: "+12025550124" }, { be: false }]) expect(() => assertScope(state(), { ...scope(), ...patch })).toThrow("does not match");
    expect(() => assertScope(newInquiry(), scope())).toThrow();
  });
  it("persists exact prepared facts and source audit without storing contact in audit", () => {
    const { s, proposal } = prepared();
    expect(proposal.summary).toContain("Asia/Kolkata"); expect(s.stage).toBe("proposed");
    expect(s.audit.some(e => e.records?.some(r => r.id === properties[0]!.id && r.version === 1))).toBe(true);
    expect(JSON.stringify(s.audit)).not.toContain(contact.phone);
    expect(() => encode(JSON.parse(JSON.stringify(s)))).not.toThrow();
  });
  it("invalidates choices on material changes and rejects late search results", () => {
    const { s } = prepared();
    applyAction(s, "requirements", { requirements: { minBedrooms: 3 } }, LATER);
    expect(s.proposal).toBeNull(); expect(s.properties).toEqual({}); expect(s.requirements?.version).toBe(2);
    expect(() => applyAction(s, "search_result", { version: 1, properties: [] }, LATER)).toThrow("changed while");
  });
  it("rejects a vendor response that violates hard filters or advertises occupied slots", () => {
    const s = state(); applyAction(s, "requirements", { requirements: { budgetMaxMinor: 1 } }, NOW);
    expect(() => applyAction(s, "search_result", { version: 1, properties: [properties[0]] }, NOW)).toThrow("hard filters");
    const c = prepared(); expect(() => applyAction(c.s, "slots_result", { property: c.p, slots: [{ ...c.slot, available: false }] }, NOW)).toThrow("unavailable");
  });
  it("blocks booking before explicit confirmation and with mismatched versions", () => {
    const { s, p, slot, proposal } = prepared();
    expect(() => applyAction(s, "claim", { proposalId: proposal.id, proposalVersion: proposal.version, property: p, slot, bookingEnabled: true }, LATER)).toThrow("Confirm");
    expect(() => applyAction(s, "confirm", { proposalId: proposal.id, proposalVersion: 2, acceptance: "accepted", utterance: "yes" }, LATER)).toThrow("current proposal");
  });
  it("withdraws earlier acceptance on explicit rejection or ambiguity", () => {
    for (const acceptance of ["rejected", "ambiguous"]) {
      const { s, p, slot, proposal } = accepted();
      applyAction(s, "confirm", { proposalId: proposal.id, proposalVersion: proposal.version, acceptance, utterance: "Not sure" }, LATER);
      expect(s.proposal?.confirmation).toBeNull();
      expect(() => applyAction(s, "claim", { proposalId: proposal.id, proposalVersion: 1, property: p, slot, bookingEnabled: true }, LATER)).toThrow();
    }
  });
  it("enforces both call-time and current booking flags", () => {
    const { s, p, slot, proposal } = accepted(), input = { proposalId: proposal.id, proposalVersion: 1, property: p, slot, bookingEnabled: false };
    expect(() => applyAction(s, "claim", input, LATER)).toThrow("disabled");
    s.binding!.bookingEnabled = false; expect(() => applyAction(s, "claim", { ...input, bookingEnabled: true }, LATER)).toThrow("disabled");
  });
  it("creates one immutable dispatch claim, forbids edits while uncertain and retains the original receipt", () => {
    const { s, p, slot, proposal } = accepted(), input = { proposalId: proposal.id, proposalVersion: 1, property: p, slot, bookingEnabled: true };
    const op = applyAction(s, "claim", input, LATER) as InquiryOperation;
    expect(s.stage).toBe("dispatching"); expect(Object.keys(s.operations)).toHaveLength(1);
    expect(() => applyAction(s, "requirements", { requirements: parseRequirements({ minBedrooms: 4 }) }, LATER)).toThrow("existing request");
    applyAction(s, "settle", { operationId: op.request.operationId, result: { status: "pending", operationId: op.request.operationId, retryAfterMs: 1000 } }, LATER);
    expect(s.stage).toBe("pending");
    expect(applyAction(s, "claim", input, "2026-12-01T04:00:00Z")).toEqual(op); // expiry cannot create a new logical operation
    const committed = bookVisit(newCrmState(NOW), op.request, LATER).result;
    applyAction(s, "settle", { operationId: op.request.operationId, result: committed }, LATER);
    expect(s.stage).toBe("booked"); expect(Object.keys(s.operations)).toHaveLength(1);
    expect(applyAction(s, "operation", { operationId: op.request.operationId }, LATER)).toMatchObject({ state: "confirmed", result: committed });
    expect(() => applyAction(s, "operation", { operationId: "op_other_call" }, LATER)).toThrow("does not belong");
  });
  it("does not finalize a mismatched remote receipt", () => {
    const { s, p, slot, proposal } = accepted(), op = applyAction(s, "claim", { proposalId: proposal.id, proposalVersion: 1, property: p, slot, bookingEnabled: true }, LATER) as InquiryOperation;
    const result = bookVisit(newCrmState(NOW), op.request, LATER).result;
    if (result.status !== "confirmed") throw new Error("fixture must book");
    expect(() => applyAction(s, "settle", { operationId: op.request.operationId, result: { ...result, visit: { ...result.visit, propertyId: "forged" } } }, LATER)).toThrow("does not match");
    expect(s.operations[op.request.operationId]?.state).toBe("dispatching");
  });
  it("persists stable callback claims even while booking is disabled", () => {
    const s = state(); s.binding!.bookingEnabled = false;
    const first = applyAction(s, "callback_claim", { contact, reason: "Need advice" }, NOW);
    expect(applyAction(s, "callback_claim", { contact, reason: "Need advice" }, NOW)).toEqual(first);
    expect(Object.keys(s.callbacks)).toHaveLength(1); expect(s.stage).not.toBe("callback_requested");
  });
});
