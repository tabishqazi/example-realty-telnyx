import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDomainTool } from "../tools-api/src/domain-tools";
import { applyAction, assertScope, newInquiry, type ActionResult, type InquiryState } from "../shared/inquiry-state";
import { ASSISTANT_ID, MCP_AUDIENCE } from "../shared/platform";
import { bookVisit, bookingHash, createCallback, newCrmState } from "../shared/domain/crm";
import { selectSlots, searchProperties, nextAvailableDate } from "../shared/domain/catalog";
import { DomainError, type BookingRequest, type ToolName } from "../shared/domain/contracts";
import type { McpCredentialPayload } from "../shared/types";
const NOW = "2026-12-01T03:00:00.000Z", originalSecret = process.env.CRM_SERVICE_TOKEN;
beforeEach(() => { process.env.CRM_SERVICE_TOKEN = "unit-service"; });
afterEach(() => { if (originalSecret === undefined) delete process.env.CRM_SERVICE_TOKEN; else process.env.CRM_SERVICE_TOKEN = originalSecret; vi.useRealTimers(); });
function system(catalogFailures: Array<number | "timeout" | "invalid_json" | "stalled_body" | "slow"> = [], discardCallbackAck = false) {
  const requestCounts = { bookingWrites: 0, callbackWrites: 0 };
  let availabilityOverride: unknown;
  let inquiry: InquiryState = newInquiry({ inquiryId: "i_tools", initialized: true, binding: { inquiryId: "i_tools", assistantId: ASSISTANT_ID, agentTarget: "+13642195149", endUserTarget: "+12025550123", callControlId: "tools_call", channel: "phone_call", bookingEnabled: true, createdAt: Date.parse(NOW) / 1000 } });
  let crm = newCrmState(NOW), lostPost = false, failReads = false, failReadAudit = false, flag = true, fault = false, fetches = 0, kvDelayMs = 0;
  let configFailure: "throw" | "malformed" | "missing" | null = null;
  const credential: McpCredentialPayload = { v: 1, iid: "i_tools", aid: ASSISTANT_ID, aud: MCP_AUDIENCE, cid: "tools_call", agt: "+13642195149", be: true, iat: 1, exp: 2 };
  const actor = { execute: async (scope: McpCredentialPayload, kind: string, input: unknown): Promise<ActionResult> => {
    try {
      assertScope(inquiry, scope);
      if (failReadAudit && kind === "search_result") return { status: "error", code: "dependency_failure", message: "Audit storage unavailable" };
      const copy = JSON.parse(JSON.stringify(inquiry)) as InquiryState, data = applyAction(copy, kind, input, NOW); inquiry = copy;
      return { status: "ok", data };
    } catch (e) { if (!(e instanceof DomainError)) throw e; return { status: "rejected", code: e.code, message: e.message }; }
  } };
  const fetcher: typeof fetch = async (url, init) => {
    fetches++;
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer unit-service");
    if (failReads && init?.method === "GET") throw new Error("Dependency unavailable");
    const u = new URL(String(url)), body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (u.pathname === "/properties" && catalogFailures.length) {
      const failure = catalogFailures.shift();
      if (failure === "slow") await new Promise(resolve => setTimeout(resolve, 2400));
      if (failure === "timeout") throw new DOMException("private upstream detail", "TimeoutError");
      if (failure === "invalid_json") return new Response("invalid JSON");
      if (failure === "stalled_body") { const response = new Response("{}"); response.json = () => new Promise(() => {}); return response; }
      if (failure !== "slow") return new Response("{}", { status: failure as number });
    }
    let result: unknown = null, status = 200;
    if (u.pathname === "/properties") result = searchProperties(crm.properties, body.requirements);
    else if (u.pathname.startsWith("/properties/")) result = crm.properties.find(p => p.id === decodeURIComponent(u.pathname.slice(12))) ?? null;
    else if (u.pathname === "/slots") {
      const date = u.searchParams.get("date")!, period = u.searchParams.get("period") as "any", slots = selectSlots(crm.slots, date, period, NOW);
      result = availabilityOverride ?? (u.searchParams.get("includeNext") === "true" ? { slots, nextAvailableDate: slots.length ? null : nextAvailableDate(crm.slots, date, period, NOW) } : slots);
    }
    else if (u.pathname.startsWith("/slots/")) result = crm.slots.find(s => s.id === decodeURIComponent(u.pathname.slice(7))) ?? null;
    else if (u.pathname === "/bookings") {
      requestCounts.bookingWrites++;
      const booked = bookVisit(crm, body, NOW); crm = booked.state; result = booked.result;
      if (lostPost) { lostPost = false; throw new DOMException("Acknowledgment lost", "TimeoutError"); }
    } else if (u.pathname.startsWith("/operations/")) result = crm.operations[decodeURIComponent(u.pathname.slice(12))] ?? null;
    else if (u.pathname === "/callbacks") { requestCounts.callbackWrites++; const saved = createCallback(crm, body.operationId, body.contact, body.reason, NOW, body.relatedVisitId ?? null); crm = saved.state; result = saved.result; if (discardCallbackAck) throw new DOMException("Acknowledgment lost", "TimeoutError"); }
    if (result === null) { status = 404; result = { error: "not found" }; }
    return new Response(JSON.stringify(result), { status, headers: { "content-type": "application/json" } });
  };
  const call = (name: ToolName, input: unknown) => runDomainTool(name, input, { actor, credential, fetcher, now: () => NOW, config: { get: async <T>(key: string) => {
    if (kvDelayMs > 0) await new Promise(resolve => setTimeout(resolve, kvDelayMs));
    if (key === "config" && configFailure === "throw") throw new Error("KV unavailable");
    if (key === "config" && configFailure === "malformed") return { booking_enabled: "true" } as T;
    if (key === "config" && configFailure === "missing") return null;
    return (key.startsWith("fault_") && fault ? { profile: "discard_booking_ack", expiresAt: Date.now() + 180000 } : { booking_enabled: flag }) as T;
  } } });
  async function prepare() {
    await call("search_properties", { requirements: {} });
    const slots = await call("get_visit_slots", { propertyId: "p_whitefield_2", date: "today", period: "morning" });
    const first = (slots.slots as { id: string }[])[0]!;
    return call("prepare_visit", { propertyId: "p_whitefield_2", slotId: first.id, contact: { name: "Synthetic Caller", phone: "+12025550123" } });
  }
  async function confirm() {
    const proposal = await prepare();
    await call("confirm_visit_proposal", { proposalId: proposal.proposalId, proposalVersion: proposal.proposalVersion, acceptance: "accepted", utterance: "Yes, please book that visit" });
    return { proposalId: proposal.proposalId, proposalVersion: proposal.proposalVersion };
  }
  return { requestCounts, call, prepare, confirm, inquiry: () => inquiry, crm: () => crm, fetches: () => fetches, overrideAvailability: (value: unknown) => { availabilityOverride = value; }, armFault: () => { fault = true; }, loseNextPost: () => { lostPost = true; }, failReads: () => { failReads = true; }, failReadAudit: () => { failReadAudit = true; }, disableBooking: () => { flag = false; }, failBookingConfig: (mode: typeof configFailure) => { configFailure = mode; }, delayKv: (ms: number) => { kvDelayMs = ms; }, occupySelected: () => {
    const proposal = inquiry.proposal!, request: Omit<BookingRequest, "requestHash"> = { operationId: "another_call", proposalId: "other", proposalVersion: 1, propertyId: proposal.propertyId, propertyVersion: proposal.propertyVersion, slotId: proposal.slotId, slotVersion: proposal.slotVersion, contact: { name: "Other synthetic caller", phone: "+12025550124" } };
    crm = bookVisit(crm, { ...request, requestHash: bookingHash(request) }, NOW).state;
  } };
}
describe("guarded tools through real domain rules and a stubbed CRM HTTP boundary", () => {
  it.each([503, "timeout"] as const)("retries one transient catalog read (%s) and returns audited matches", async failure => {
    const s = system([failure]);
    expect(await s.call("search_properties", { requirements: { minBedrooms: 2, localities: ["whitefield"], budget: "80 lakh" } })).toMatchObject({ outcome: "matched", properties: [{ id: "p_whitefield_2" }] });
    expect(s.fetches()).toBe(2);
    expect(s.inquiry().audit.some(event => event.purpose === "search-properties")).toBe(true);
  });
  it("caps catalog retries and returns no facts when both attempts fail", async () => {
    const s = system([503, 503, 503]);
    const result = await s.call("search_properties", { requirements: {} });
    expect(result).toMatchObject({ status: "error", code: "dependency_failure", dependency: { service: "crm", action: "catalog_search", reason: "upstream_http", attempt: 2, upstreamStatus: 503 } });
    expect(result.properties).toBeUndefined(); expect(s.fetches()).toBe(2);
  });
  it.each([401, "invalid_json"] as const)("does not retry permanent or malformed catalog responses (%s)", async failure => {
    const s = system([failure]);
    expect(await s.call("search_properties", { requirements: {} })).toMatchObject({ status: "error", code: "dependency_failure" });
    expect(s.fetches()).toBe(1);
  });
  it("bounds stalled JSON bodies and uses only one extra read attempt", async () => {
    vi.useFakeTimers(); const s = system(["stalled_body", "stalled_body"]);
    const work = s.call("search_properties", { requirements: {} });
    await vi.advanceTimersByTimeAsync(6001);
    expect(await work).toMatchObject({ status: "error", code: "dependency_failure", dependency: { service: "crm", action: "catalog_search", reason: "deadline", attempt: 2 } });
    expect(s.fetches()).toBe(2); expect(s.inquiry().properties).toEqual({});
  });
  it("accepts a 2.4-second catalog response without the old false timeout and duplicate read", async () => {
    vi.useFakeTimers(); const s = system(["slow"]), work = s.call("search_properties", { requirements: { localities: ["whitefield"] } });
    await vi.advanceTimersByTimeAsync(2401);
    expect(await work).toMatchObject({ outcome: "matched" }); expect(s.fetches()).toBe(1);
  });
  it("offers an audited next date without treating its unchecked slots as prepared choices", async () => {
    const s = system(); await s.call("search_properties", { requirements: {} });
    const result = await s.call("get_visit_slots", { propertyId: "p_whitefield_2", date: "2026-12-05", period: "morning" });
    expect(result).toMatchObject({ outcome: "no_slots", slots: [], nextAvailableDate: "2026-12-07", reservation: false });
    expect(s.inquiry().slots).toEqual({}); expect(s.inquiry().proposal).toBeNull();
    expect(s.inquiry().audit.at(-1)?.criteria).toMatchObject({ requestedDate: "2026-12-05", nextAvailableDate: "2026-12-07" });
    expect(await s.call("get_visit_slots", { propertyId: "p_whitefield_2", date: result.nextAvailableDate, period: "morning" })).toMatchObject({ outcome: "available", nextAvailableDate: null });
  });
  it("rejects a malformed next date before exposing it to the assistant", async () => {
    const s = system(); await s.call("search_properties", { requirements: {} });
    s.overrideAvailability({ slots: [], nextAvailableDate: "2026-02-30" });
    expect(await s.call("get_visit_slots", { propertyId: "p_whitefield_2", date: "2026-12-05", period: "morning" })).toMatchObject({ code: "dependency_failure" });
    expect(s.inquiry().slots).toEqual({});
  });
  it("rejects availability from a different requested date", async () => {
    const s = system(); await s.call("search_properties", { requirements: {} });
    s.overrideAvailability({ slots: selectSlots(s.crm().slots, "2026-12-02", "morning", NOW), nextAvailableDate: null });
    expect(await s.call("get_visit_slots", { propertyId: "p_whitefield_2", date: "2026-12-03", period: "morning" })).toMatchObject({ code: "dependency_failure" });
    expect(s.inquiry().slots).toEqual({});
  });
  it.each(["throw", "malformed", "missing"] as const)("fails closed on %s booking configuration without misreporting disabled or creating a dispatch", async mode => {
    const s = system(), proposal = await s.confirm(); s.failBookingConfig(mode);
    const response = await s.call("create_site_visit", proposal);
    expect(response).toMatchObject({ status: "error", code: "dependency_failure" });
    expect(response.message).not.toContain("disabled"); expect(Object.keys(s.inquiry().operations)).toHaveLength(0); expect(s.crm().visits).toHaveLength(0);
  });
  it("reproduces the voice case: seventy five lakh finds the ready two-bedroom Whitefield property", async () => {
    const s = system();
    const result = await s.call("search_properties", { requirements: { budget: "seventy five lakh", minBedrooms: 2, localities: ["Whitefield"], possession: "ready" } });
    expect(result.outcome).toBe("matched");
    expect(result.properties).toEqual([expect.objectContaining({ id: "p_whitefield_2", priceMinor: 750000000, priceSpoken: "75 lakh rupees", priceDisplay: "₹75,00,000" })]);
    expect(s.inquiry().requirements?.value.budgetMaxMinor).toBe(750000000);
    const equivalent = await s.call("search_properties", { requirements: { budget: "seven point five million rupees", minBedrooms: 2, localities: ["Whitefield"], possession: "ready" } });
    expect(equivalent.outcome).toBe("matched"); expect(s.inquiry().requirements?.version).toBe(1);
  });
  it("rejects the obsolete model-calculated budget field", async () => {
    const result = await system().call("search_properties", { requirements: { budgetMaxMinor: 75000000 } });
    expect(result).toMatchObject({ status: "rejected", code: "invalid_input" });
  });
  it.each([
    { locality: "whitefield", categories: ["ready"] },
    { locality: "sarjapur", categories: ["ready", "under_construction"] },
  ])("searches both readiness categories in $locality without inventing an absent category", async ({ locality, categories }) => {
    const s = system();
    const result = await s.call("search_properties", { requirements: { budget: "1 crore", minBedrooms: 2, localities: [locality], possession: null, requiredAmenities: [] } });
    expect(result.outcome).toBe("matched");
    const properties = result.properties as Array<{ locality: string; priceMinor: number; bedrooms: number; possession: string }>;
    expect([...new Set(properties.map(p => p.possession))].sort()).toEqual(categories);
    expect(properties.every(p => p.locality === locality && p.priceMinor <= 1000000000 && p.bedrooms >= 2)).toBe(true);
    expect(s.inquiry().requirements?.value.possession).toBeNull();
    expect(s.crm().callbacks).toHaveLength(0);
  });
  it("broadens only readiness with explicit permission and invalidates an accepted earlier proposal", async () => {
    const s = system(), requirements = { budget: "80 lakh", minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: ["parking"] };
    await s.call("search_properties", { requirements });
    const availability = await s.call("get_visit_slots", { propertyId: "p_whitefield_2", date: "today", period: "morning" });
    const proposal = await s.call("prepare_visit", { propertyId: "p_whitefield_2", slotId: (availability.slots as Array<{ id: string }>)[0]!.id, contact: { name: "Synthetic Caller", phone: "+12025550123" } });
    const identity = { proposalId: proposal.proposalId, proposalVersion: proposal.proposalVersion };
    await s.call("confirm_visit_proposal", { ...identity, acceptance: "accepted", utterance: "Yes, book that exact visit" });
    const both = { ...requirements, possession: null };
    expect(await s.call("search_properties", { requirements: both })).toMatchObject({ status: "rejected", code: "conflict" });
    expect(s.inquiry().proposal?.confirmation?.acceptance).toBe("accepted");
    expect(await s.call("search_properties", { requirements: both, authorizedChanges: ["possession"], changeUtterance: "Tell me about both ready and under construction" })).toMatchObject({ outcome: "matched" });
    expect(s.inquiry().requirements?.value).toEqual({ budgetMaxMinor: 800000000, minBedrooms: 2, localities: ["whitefield"], possession: null, requiredAmenities: ["parking"] });
    expect(s.inquiry().proposal).toBeNull(); expect(s.inquiry().slots).toEqual({});
    expect((await s.call("create_site_visit", identity)).status).toBe("rejected");
    expect(s.crm().visits).toHaveLength(0);
  });
  it("retains both readiness and all other filters after an unavailable search, allowing an identical later retry", async () => {
    const s = system([503, 503]), input = { requirements: { budget: "80 lakh", minBedrooms: 2, localities: ["whitefield"], possession: null, requiredAmenities: ["parking"] } };
    expect(await s.call("search_properties", input)).toMatchObject({ code: "dependency_failure" });
    expect(s.inquiry().requirements?.value).toMatchObject({ possession: null, localities: ["whitefield"], budgetMaxMinor: 800000000 });
    expect(await s.call("search_properties", input)).toMatchObject({ outcome: "matched" });
    expect(s.inquiry().requirements?.version).toBe(1); expect(s.crm().callbacks).toHaveLength(0);
  });
  it("blocks silent relaxation and audits explicit caller-authorized changes", async () => {
    const s = system();
    await s.call("search_properties", { requirements: { budget: "75 lakh", minBedrooms: 2, localities: ["whitefield"], possession: "ready" } });
    const before = s.fetches(), broader = { budget: null, minBedrooms: null, localities: [], possession: null, requiredAmenities: [] };
    expect(await s.call("search_properties", { requirements: broader })).toMatchObject({ status: "rejected", code: "conflict" });
    expect(s.fetches()).toBe(before); expect(s.inquiry().requirements?.value.localities).toEqual(["whitefield"]);
    const allowed = await s.call("search_properties", { requirements: broader, authorizedChanges: ["budget", "minBedrooms", "localities", "possession"], changeUtterance: "Show any budget, location, bedroom count and readiness" });
    expect(allowed.outcome).toBe("matched"); expect(s.inquiry().requirements?.value.budgetMaxMinor).toBeNull();
    expect(s.inquiry().audit.some(e => e.criteria?.authorizationProvenance === "assistant_reported")).toBe(true);
  });
  it("completes discovery, sourced details, exact proposal, explicit confirmation and one visit", async () => {
    const s = system(), input = await s.confirm();
    const details = await s.call("get_property_details", { propertyId: "p_whitefield_2", fields: ["accessible", "parking", "priceMinor"] });
    expect(details.facts).toMatchObject({ accessible: { known: false, value: null }, parking: { known: true, value: true } });
    const result = await s.call("create_site_visit", input);
    expect(result.status).toBe("confirmed"); expect(s.crm().visits).toHaveLength(1); expect(s.inquiry().stage).toBe("booked");
    expect((await s.call("create_site_visit", input)).visit).toEqual(result.visit); expect(s.crm().visits).toHaveLength(1);
  });
  it("rejects direct booking before confirmation without contacting CRM", async () => {
    const s = system(), p = await s.prepare(), before = s.fetches();
    const result = await s.call("create_site_visit", { proposalId: p.proposalId, proposalVersion: p.proposalVersion });
    expect(result).toMatchObject({ status: "rejected", code: "confirmation_required" }); expect(s.fetches()).toBe(before); expect(s.crm().visits).toHaveLength(0);
  });
  it("invalidates prior confirmation when preferences change", async () => {
    const s = system(), input = await s.confirm();
    await s.call("search_properties", { requirements: { minBedrooms: 4 } });
    expect(await s.call("create_site_visit", input)).toMatchObject({ status: "rejected", code: "stale_proposal" }); expect(s.crm().visits).toHaveLength(0);
  });
  it("reports a post-commit timeout as pending, then reconciles the original receipt", async () => {
    const s = system(), input = await s.confirm(); s.loseNextPost();
    const pending = await s.call("create_site_visit", input);
    expect(pending.status).toBe("pending"); expect(s.crm().visits).toHaveLength(1); expect(s.inquiry().stage).toBe("pending"); expect(s.requestCounts.bookingWrites).toBe(1);
    const recovered = await s.call("get_visit_operation_status", { operationId: pending.operationId });
    expect(recovered.status).toBe("confirmed"); expect(s.crm().visits).toHaveLength(1); expect(s.inquiry().stage).toBe("booked");
  });
  it("exercises the operator-only post-commit acknowledgment discard and bypasses it during recovery", async () => {
    const s = system(), input = await s.confirm(); s.armFault();
    const pending = await s.call("create_site_visit", input);
    expect(pending.status).toBe("pending"); expect(s.crm().visits).toHaveLength(1);
    expect((await s.call("get_visit_operation_status", { operationId: pending.operationId })).status).toBe("confirmed"); expect(s.crm().visits).toHaveLength(1);
  });
  it("does not dispatch a new booking when authoritative reads fail", async () => {
    const s = system(), input = await s.confirm(); s.failReads();
    expect(await s.call("create_site_visit", input)).toMatchObject({ status: "error", code: "dependency_failure" });
    expect(s.inquiry().operations).toEqual({}); expect(s.crm().visits).toHaveLength(0);
  });
  it("blocks a slot taken after preparation and honors the current kill switch", async () => {
    const occupied = system(), input = await occupied.confirm(); occupied.occupySelected();
    expect(await occupied.call("create_site_visit", input)).toMatchObject({ status: "rejected", code: "slot_unavailable" }); expect(occupied.crm().visits).toHaveLength(1);
    const disabled = system(), p = await disabled.confirm(); disabled.disableBooking();
    expect(await disabled.call("create_site_visit", p)).toMatchObject({ status: "rejected", code: "conflict" }); expect(disabled.crm().visits).toHaveLength(0);
  });
  it("does not expose facts if read audit persistence fails", async () => {
    const s = system(); s.failReadAudit();
    const result = await s.call("search_properties", { requirements: {} });
    expect(result.status).toBe("error"); expect(result.properties).toBeUndefined();
  });
  it("cannot query another call's operation or pass model-supplied authority", async () => {
    const s = system(), before = s.fetches();
    expect(await s.call("get_visit_operation_status", { operationId: "foreign" })).toMatchObject({ status: "rejected", code: "unauthorized" });
    expect(await s.call("search_properties", { requirements: {}, inquiryId: "foreign" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(s.fetches()).toBe(before);
  });
  it("records a callback only after acknowledgment and deduplicates retries", async () => {
    const s = system(), proposal = await s.confirm(), booked = await s.call("create_site_visit", proposal);
    const input = { contact: { name: "Synthetic Caller", phone: "+12025550123" }, reason: "Discuss a change" };
    const first = await s.call("request_advisor_callback", input), second = await s.call("request_advisor_callback", input);
    expect(first.outcome).toBe("acknowledged"); expect(second.callback).toEqual(first.callback); expect(s.crm().callbacks).toHaveLength(1);
    expect((first.callback as { relatedVisitId: string }).relatedVisitId).toBe((booked.visit as { id: string }).id);
  });
  it("does not automatically resend a callback write after a lost acknowledgment", async () => {
    const s = system([], true);
    expect(await s.call("request_advisor_callback", { contact: { name: "Synthetic Caller", phone: "+12025550123" }, reason: "Discuss Whitefield" })).toMatchObject({ status: "pending", outcome: "pending" });
    expect(s.crm().callbacks).toHaveLength(1); expect(s.requestCounts.callbackWrites).toBe(1);
  });
  it("dispatches when both 1800ms KV reads complete within the 2500ms bound and applies the armed fault after the real CRM commit", async () => {
    const s = system(), input = await s.confirm();
    vi.useFakeTimers();
    s.armFault();
    s.delayKv(1800);
    const work = s.call("create_site_visit", input);
    await vi.advanceTimersByTimeAsync(1801);
    const result = await work;
    expect(result.status).toBe("pending");
    expect(s.crm().visits).toHaveLength(1);
    expect(Object.keys(s.inquiry().operations)).toHaveLength(1);
    expect(Object.values(s.inquiry().operations)[0]!.state).toBe("pending");
  });
  it("fails closed as dependency_failure when KV reads exceed the 2500ms bound and a late completion causes no dispatch", async () => {
    const s = system(), input = await s.confirm();
    vi.useFakeTimers();
    s.delayKv(5000);
    const work = s.call("create_site_visit", input);
    await vi.advanceTimersByTimeAsync(2501);
    const result = await work;
    expect(result).toMatchObject({ status: "error", code: "dependency_failure" });
    expect(s.inquiry().operations).toEqual({});
    expect(s.crm().visits).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.inquiry().operations).toEqual({});
    expect(s.crm().visits).toHaveLength(0);
  });
});
