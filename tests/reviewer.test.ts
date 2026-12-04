import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler from "../tools-api/src/index";
import { handleReviewerApi } from "../tools-api/src/reviewer-handlers";
import type { ReviewerEnv } from "../tools-api/src/reviewer-handlers";
import {
  maskContact,
  projectOperation,
  projectInquiry,
  projectSnapshot,
  ReviewerShapeError,
} from "../tools-api/src/reviewer-projection";

const ORIGIN = "https://tools-api-5531d4c9-d.telnyxcompute.com";
const ADMIN_TOKEN = "unit-admin";
const CRM_ADMIN_TOKEN = "unit-crm-admin";

it("projects operator-review recovery without returning internal failure text or contact data", () => {
  const view = projectOperation({ request: { operationId: "op_recovery", contact: { name: "Private Caller", phone: "+12025550123" } }, state: "pending", attempts: 1, result: null, recovery: { attempts: 5, terminal: true, lastClassification: "operator_review", nextAt: 1234, lastFailure: "raw secret error", contact: "private" } });
  expect(view.recovery).toEqual({ state: "operator_review", attempts: 5, nextAt: null });
  expect(view.state).toBe("pending"); expect(JSON.stringify(view)).not.toMatch(/Private|12025550123|raw secret|lastFailure|contact/);
});

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;
  process.env.CRM_ADMIN_TOKEN = CRM_ADMIN_TOKEN;
});
afterEach(() => {
  for (const key of ["ADMIN_TOKEN", "CRM_ADMIN_TOKEN"]) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

interface StoredConfig {
  booking_enabled: boolean;
  agency_name?: string;
  timezone?: string;
}

function makeEnv(opts: { inquiry?: unknown; config?: StoredConfig } = {}) {
  const store = new Map<string, string>();
  const config = opts.config ?? { booking_enabled: true, agency_name: "Example Realty", timezone: "Asia/Kolkata" };
  store.set("config", JSON.stringify(config));
  const CONFIG = {
    get: async <T = unknown>(key: string) =>
      store.has(key) ? (JSON.parse(store.get(key)!) as T) : null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
  const INQUIRY = {
    idFromName: (_id: string) => ({
      getDomain: async () => opts.inquiry ?? null,
    }),
  };
  const env = { INQUIRY, CONFIG } as unknown as ReviewerEnv;
  const dump = () => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of store) out[k] = JSON.parse(v);
    return out;
  };
  return { env, store, dump };
}

function req(path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (!headers.authorization) headers.authorization = "Bearer " + ADMIN_TOKEN;
  if (init.method && init.method !== "GET" && !headers.origin) headers.origin = ORIGIN;
  return new Request(ORIGIN + path, { ...init, headers });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeSnapshot() {
  return {
    schema: 1,
    epoch: "2026-12-02T09:00:00.000Z",
    properties: [
      {
        id: "p_whitefield_2",
        version: 1,
        title: "<script>alert('xss')</script> Whitefield residence",
        locality: "whitefield",
        priceMinor: 750_000_000,
        currency: "INR",
        bedrooms: 2,
        possession: "ready",
        amenities: { parking: true, accessible: null, lift: true, power_backup: true, gym: true, pool: false },
        updatedAt: "2026-12-01T03:00:00.000Z",
      },
    ],
    slots: [
      {
        id: "s_2026-12-04_14",
        version: 1,
        advisorId: "advisor_demo_1",
        startAt: "2026-12-04T08:30:00.000Z",
        endAt: "2026-12-04T09:00:00.000Z",
        timezone: "Asia/Kolkata",
        available: false,
        updatedAt: "2026-12-01T03:00:00.000Z",
      },
    ],
    visits: [
      {
        id: "visit_alias_1",
        operationId: "op_one",
        propertyId: "p_whitefield_2",
        slotId: "s_2026-12-04_14",
        advisorId: "advisor_demo_1",
        contact: { name: "Priya Sharma", phone: "+919876543210" },
        createdAt: "2026-12-02T09:10:00.000Z",
      },
    ],
    callbacks: [
      {
        id: "cb_alias_1",
        operationId: "cbop_one",
        contact: { name: "Aman Verma", phone: "+919812345678" },
        reason: "Please call me back about parking before the visit.",
        createdAt: "2026-12-02T09:12:00.000Z",
        relatedVisitId: "visit_alias_1",
      },
    ],
    operations: {
      op_one: { kind: "booking", hash: "abc123hashvalue", result: { status: "confirmed", visit: { id: "visit_alias_1" } } },
    },
    audit: [],
  };
}

function makeInquiry() {
  return {
    schema: 2,
    inquiryId: "i_demo_snapshot",
    initialized: true,
    binding: {
      inquiryId: "i_demo_snapshot",
      assistantId: "assistant-97b2ea22-9cfe-4d36-a4d5-c7a7b0de0a7c",
      agentTarget: "+13642195149",
      endUserTarget: "+19999999999",
      callControlId: "call_demo",
      channel: "phone_call",
      bookingEnabled: true,
      createdAt: 1733000000,
    },
    accessCount: 3,
    lastToolAt: 1733000123,
    lastToolName: "search_properties",
    audit: [
      {
        seq: 1,
        at: 1733000000,
        source: "mcp:search_properties",
        purpose: "requirements-update",
        outcome: "ok",
        detail: "Material requirement changes invalidate earlier choices and confirmation",
        records: [{ id: "p_whitefield_2", version: 1, fields: ["id", "version"] }],
        fieldsRetrieved: ["budgetMaxMinor"],
        fieldsExposed: ["id", "version", "title"],
        operationId: undefined,
        criteria: {
          requirementsVersion: 1,
          requirements: { budgetMaxMinor: 750000000, minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: ["parking"] },
          budgetPhrase: "75 lakh",
          authorizedChanges: ["budget"],
          authorizationProvenance: "assistant_reported",
          authorizationQuoteHash: "deadbeefhash",
        },
      },
    ],
    stage: "pending",
    requirements: {
      version: 1,
      value: { budgetMaxMinor: 750_000_000, minBedrooms: 2, localities: ["whitefield"], possession: "ready", requiredAmenities: ["parking"] },
    },
    properties: {},
    slots: {},
    proposal: {
      id: "pr_demo_1",
      version: 1,
      requirementsVersion: 1,
      propertyId: "p_whitefield_2",
      propertyVersion: 1,
      slotId: "s_2026-12-04_14",
      slotVersion: 1,
      contact: { name: "Priya Sharma", phone: "+919876543210" },
      summary: "Whitefield residence, 2026-12-04 14:00, Priya Sharma, +919876543210",
      hash: "proposalhash_demo_1",
      createdAt: "2026-12-02T09:05:00.000Z",
      expiresAt: "2026-12-02T09:10:00.000Z",
      confirmation: {
        acceptance: "accepted",
        utterance: "Yes I confirm, please book the visit.",
        provenance: "assistant_reported",
        observedAt: "2026-12-02T09:07:00.000Z",
      },
    },
    proposalVersion: 1,
    operations: {
      op_pending: {
        request: {
          operationId: "op_pending",
          requestHash: "pendinghash",
          proposalId: "pr_demo_1",
          proposalVersion: 1,
          propertyId: "p_whitefield_2",
          propertyVersion: 1,
          slotId: "s_2026-12-04_14",
          slotVersion: 1,
          contact: { name: "Priya Sharma", phone: "+919876543210" },
        },
        state: "pending",
        attempts: 1,
        result: { status: "pending", operationId: "op_pending", retryAfterMs: 1000 },
      },
      op_confirmed: {
        request: {
          operationId: "op_confirmed",
          requestHash: "confirmedhash",
          proposalId: "pr_demo_1",
          proposalVersion: 1,
          propertyId: "p_whitefield_2",
          propertyVersion: 1,
          slotId: "s_2026-12-04_14",
          slotVersion: 1,
          contact: { name: "Priya Sharma", phone: "+919876543210" },
        },
        state: "confirmed",
        attempts: 1,
        result: {
          status: "confirmed",
          visit: {
            id: "visit_real_1",
            operationId: "op_confirmed",
            propertyId: "p_whitefield_2",
            slotId: "s_2026-12-04_14",
            advisorId: "advisor_demo_1",
            contact: { name: "Priya Sharma", phone: "+919876543210" },
            createdAt: "2026-12-02T09:15:00.000Z",
          },
        },
      },
    },
    callbacks: {
      cbop_one: {
        id: "cbop_one",
        contact: { name: "Priya Sharma", phone: "+919876543210" },
        reason: "Please call me back about parking.",
        relatedVisitId: "visit_real_1",
        result: null,
      },
    },
  };
}

describe("reviewer projection purity", () => {
  it("masks contact name to first initial and phone to last four digits", () => {
    expect(maskContact({ name: "Priya Sharma", phone: "+919876543210" })).toEqual({ name: "P.", phone: "****3210" });
    expect(maskContact({ name: "Aman", phone: "91987654" })).toEqual({ name: "A.", phone: "****7654" });
    expect(maskContact({})).toEqual({ name: "unknown", phone: "****" });
  });

  it("never projects raw contacts, utterances, hashes, reasons or request hashes in snapshot", () => {
    const view = projectSnapshot(makeSnapshot());
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("Priya");
    expect(serialized).not.toContain("+919876543210");
    expect(serialized).not.toContain("91987654");
    expect(serialized).not.toContain("Please call me back");
    expect(serialized).not.toContain("abc123hashvalue");
    expect(view.visits[0]!.contact).toEqual({ name: "P.", phone: "****3210" });
    expect(view.callbacks[0]!.contact).toEqual({ name: "A.", phone: "****5678" });
    expect(view).not.toHaveProperty("operations");
    expect(view).not.toHaveProperty("audit");
  });

  it("preserves a malicious title as plain data without interpreting markup", () => {
    const view = projectSnapshot(makeSnapshot());
    expect(view.properties[0]!.title).toBe("<script>alert('xss')</script> Whitefield residence");
  });

  it("throws ReviewerShapeError on a malformed CRM snapshot", () => {
    expect(() => projectSnapshot({ schema: 1, properties: "oops" })).toThrow(ReviewerShapeError);
    expect(() => projectSnapshot({})).toThrow(ReviewerShapeError);
  });

  it("inquiry projection drops proposal contact/summary/hash and confirmation utterance", () => {
    const view = projectInquiry(makeInquiry());
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("Priya");
    expect(serialized).not.toContain("+919876543210");
    expect(serialized).not.toContain("Yes I confirm");
    expect(serialized).not.toContain("Please call me back");
    expect(serialized).not.toContain("proposalhash_demo_1");
    expect(serialized).not.toContain("requestHash");
    expect(view.proposal).not.toHaveProperty("contact");
    expect(view.proposal).not.toHaveProperty("summary");
    expect(view.proposal).not.toHaveProperty("hash");
    expect(view.proposal!.confirmation).not.toHaveProperty("utterance");
  });

  it("keeps only allowlisted criteria fields from audit criteria", () => {
    const view = projectInquiry(makeInquiry());
    const criteria = view.audit[0]!.criteria!;
    expect(criteria).toBeDefined();
    expect(criteria.requirementsVersion).toBe(1);
    expect(criteria.authorizationProvenance).toBe("assistant_reported");
    expect(criteria.requirements).toMatchObject({ localities: ["whitefield"] });
    expect(criteria).not.toHaveProperty("budgetPhrase");
    expect(criteria).not.toHaveProperty("authorizedChanges");
    expect(criteria).not.toHaveProperty("authorizationQuoteHash");
  });

  it("never presents a pending claim as confirmed, and confirmed only carries a receipt", () => {
    const view = projectInquiry(makeInquiry());
    const pending = view.operations.find((o) => o.id === "op_pending")!;
    const confirmed = view.operations.find((o) => o.id === "op_confirmed")!;
    expect(pending.state).toBe("pending");
    expect(pending.receipt).toBeNull();
    expect(pending.result!.status).toBe("pending");
    expect(confirmed.state).toBe("confirmed");
    expect(confirmed.receipt).not.toBeNull();
    expect(confirmed.receipt!.id).toBe("visit_real_1");
    const serialized = JSON.stringify(view.operations);
    expect(serialized).not.toContain("requestHash");
  });
});

describe("reviewer HTTP wiring via the function entrypoint", () => {
  it("serves the sign-in shell at / and keeps protected data behind auth", async () => {
    const page = await handler.fetch(new Request(ORIGIN + "/"), { INQUIRY: { idFromName: () => ({}) }, CONFIG: { get: async () => null } } as unknown as Parameters<typeof handler.fetch>[1]);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("Example Realty reviewer workspace");
    expect(html).toContain("sign in");
  });

  it("rejects unauthenticated reviewer reads with 401 and no CORS header", async () => {
    const { env } = makeEnv();
    const response = await handler.fetch(new Request(ORIGIN + "/reviewer/api/snapshot"), env as unknown as Parameters<typeof handler.fetch>[1]);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    const body = await response.json();
    expect(body.error).toBe("unauthorized");
  });

  it("returns no-store on every protected route", async () => {
    const fetcher = async () => jsonResponse(200, makeSnapshot());
    const statusFetcher = async () => jsonResponse(200, { agency: "Example Realty", visits: 1, canonicalVisits: 1, callbacks: 0, epoch: "2026-12-02T09:00:00.000Z" });
    const routeFetcher: typeof fetch = (path) => (String(path).endsWith("/status") ? statusFetcher() : fetcher());
    const paths = ["/reviewer/api/snapshot", "/reviewer/api/status", "/reviewer/api/flags", "/reviewer/api/inquiries/i_demo_snapshot"];
    for (const path of paths) {
      const fixture = makeEnv({ inquiry: makeInquiry() });
      const r = await handleReviewerApi(req(path), fixture.env, { fetcher: routeFetcher });
      expect(r).not.toBeNull();
      expect(r!.status).toBe(200);
      expect(r!.headers.get("cache-control")).toBe("no-store");
    }
  });
});

describe("reviewer CRM proxy", () => {
  it("proxies the authoritative CRM using CRM_ADMIN_TOKEN, never the browser token", async () => {
    let captured = "";
    const fetcher: typeof fetch = async (_url, init: RequestInit = {}) => {
      captured = (init.headers as Record<string, string>).authorization ?? "";
      return jsonResponse(200, makeSnapshot());
    };
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/snapshot"), env, { fetcher });
    expect(response!.status).toBe(200);
    expect(captured).toBe("Bearer " + CRM_ADMIN_TOKEN);
    expect(captured).not.toContain(ADMIN_TOKEN);
    const body = await response!.text();
    expect(body).not.toContain(CRM_ADMIN_TOKEN);
    expect(body).not.toContain(ADMIN_TOKEN);
  });

  it("returns an explicit error on CRM non-200", async () => {
    const fetcher = async () => jsonResponse(500, { error: "boom" });
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/snapshot"), env, { fetcher });
    expect(response!.status).toBe(502);
    const body = await response!.json();
    expect(body.error).toBe("crm_error");
    expect(JSON.stringify(body)).not.toContain(CRM_ADMIN_TOKEN);
  });

  it("reports a timeout within the configured deadline", async () => {
    const fetcher = async () => new Promise<Response>(() => { /* never resolves */ });
    const { env } = makeEnv();
    const start = Date.now();
    const response = await handleReviewerApi(req("/reviewer/api/snapshot"), env, { fetcher, crmDeadlineMs: 40 });
    expect(response!.status).toBe(504);
    expect(Date.now() - start).toBeLessThan(2000);
    const body = await response!.json();
    expect(body.error).toBe("crm_timeout");
  });

  it("reports a network failure as crm_unavailable, distinct from timeout", async () => {
    const fetcher = async () => Promise.reject(new Error("network down"));
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/snapshot"), env, { fetcher, crmDeadlineMs: 40 });
    expect(response!.status).toBe(503);
    const body = await response!.json();
    expect(body.error).toBe("crm_unavailable");
  });

  it("rejects a malformed CRM status payload", async () => {
    const fetcher = async () => jsonResponse(200, { visits: "nope" });
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/status"), env, { fetcher });
    expect(response!.status).toBe(502);
    const body = await response!.json();
    expect(body.error).toBe("crm_bad_shape");
  });

  it("fails closed when CRM_ADMIN_TOKEN is missing", async () => {
    delete process.env.CRM_ADMIN_TOKEN;
    const fetcher = async () => jsonResponse(200, makeSnapshot());
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/snapshot"), env, { fetcher });
    expect(response!.status).toBe(503);
    const body = await response!.json();
    expect(body.error).toBe("reviewer_not_configured");
  });

  it("exposes legacy and canonical visit counts separately via status", async () => {
    const fetcher = async () => jsonResponse(200, { agency: "Example Realty", visits: 9, canonicalVisits: 2, callbacks: 1, epoch: "2026-12-02T09:00:00.000Z" });
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/status"), env, { fetcher });
    expect(response!.status).toBe(200);
    const body = await response!.json();
    expect(body).toEqual({ agency: "Example Realty", legacyVisitCount: 7, canonicalVisits: 2, callbacks: 1, epoch: "2026-12-02T09:00:00.000Z" });
  });
});

describe("reviewer mutations", () => {
  it("denies same-origin mismatch for flags", async () => {
    const { env } = makeEnv();
    const response = await handleReviewerApi(
      new Request(ORIGIN + "/reviewer/api/flags", { method: "POST", headers: { authorization: "Bearer " + ADMIN_TOKEN, origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ booking_enabled: false }) }),
      env,
    );
    expect(response!.status).toBe(403);
    const body = await response!.json();
    expect(body.error).toBe("forbidden_origin");
  });

  it("requires Origin even for same-origin mutations", async () => {
    const { env } = makeEnv();
    const response = await handleReviewerApi(
      new Request(ORIGIN + "/reviewer/api/flags", { method: "POST", headers: { authorization: "Bearer " + ADMIN_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ booking_enabled: false }) }),
      env,
    );
    expect(response!.status).toBe(403);
  });

  it("rejects unknown input fields on flags mutation", async () => {
    const { env } = makeEnv();
    const response = await handleReviewerApi(
      req("/reviewer/api/flags", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ booking_enabled: false, extra: 1 }) }),
      env,
    );
    expect(response!.status).toBe(400);
    const body = await response!.json();
    expect(body.error).toBe("invalid_fields");
  });

  it("preserves existing known config fields when toggling the booking flag", async () => {
    const fixture = makeEnv({ config: { booking_enabled: true, agency_name: "Example Realty", timezone: "Asia/Kolkata" } });
    const response = await handleReviewerApi(
      req("/reviewer/api/flags", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ booking_enabled: false }) }),
      fixture.env,
    );
    expect(response!.status).toBe(200);
    const body = await response!.json();
    expect(body).toEqual({ ok: true, booking_enabled: false, config_ok: true });
    expect(fixture.dump().config).toEqual({ booking_enabled: false, agency_name: "Example Realty", timezone: "Asia/Kolkata" });
  });

  it("GET /flags reports the actual flag value, fail-closed on malformed config", async () => {
    const fixture = makeEnv();
    fixture.store.delete("config");
    fixture.store.set("config", JSON.stringify({ booking_enabled: "true" }));
    const response = await handleReviewerApi(req("/reviewer/api/flags"), fixture.env);
    expect(response!.status).toBe(503);
    const body = await response!.json();
    expect(body).toEqual({ booking_enabled: false, config_ok: false, dependencyError: { code: "invalid_config" } });
  });
  it("authenticates the reviewer session without touching unavailable configuration", async () => {
    const fixture = makeEnv(); fixture.env.CONFIG.get = async () => { throw new Error("KV unavailable"); };
    const denied = await handleReviewerApi(new Request(ORIGIN + "/reviewer/api/session"), fixture.env);
    expect(denied!.status).toBe(401);
    const response = await handleReviewerApi(req("/reviewer/api/session"), fixture.env);
    expect(response!.status).toBe(200); expect(response!.headers.get("cache-control")).toBe("no-store"); expect(await response!.json()).toEqual({ authenticated: true });
  });

  it("arms and clears the scoped fault with the same semantics as the admin endpoint", async () => {
    const fixture = makeEnv({ inquiry: makeInquiry() });
    const before = Date.now();
    const arm = await handleReviewerApi(
      req("/reviewer/api/inquiries/i_demo_snapshot/fault", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ profile: "discard_booking_ack" }) }),
      fixture.env,
    );
    const armed = await arm!.json();
    expect(arm!.status).toBe(200);
    expect(armed).toEqual({ armed: true, profile: "discard_booking_ack", expiresAt: expect.any(Number) });
    expect(armed.expiresAt).toBeGreaterThanOrEqual(before + 180_000);
    expect(armed.expiresAt).toBeLessThanOrEqual(Date.now() + 180_000 + 1000);
    expect(fixture.dump()["fault_i_demo_snapshot"]).toEqual({ profile: "discard_booking_ack", expiresAt: armed.expiresAt });

    const clear = await handleReviewerApi(
      req("/reviewer/api/inquiries/i_demo_snapshot/fault", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ profile: "off" }) }),
      fixture.env,
    );
    const cleared = await clear!.json();
    expect(clear!.status).toBe(200);
    expect(cleared).toEqual({ armed: false, profile: "off", expiresAt: 0 });
  });

  it("rejects an invalid fault profile", async () => {
    const fixture = makeEnv({ inquiry: makeInquiry() });
    const response = await handleReviewerApi(
      req("/reviewer/api/inquiries/i_demo_snapshot/fault", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ profile: "delete_all" }) }),
      fixture.env,
    );
    expect(response!.status).toBe(400);
  });

  it("requires same-origin for the fault mutation", async () => {
    const fixture = makeEnv({ inquiry: makeInquiry() });
    const response = await handleReviewerApi(
      new Request(ORIGIN + "/reviewer/api/inquiries/i_demo_snapshot/fault", { method: "POST", headers: { authorization: "Bearer " + ADMIN_TOKEN, origin: "https://evil.example", "content-type": "application/json" }, body: JSON.stringify({ profile: "discard_booking_ack" }) }),
      fixture.env,
    );
    expect(response!.status).toBe(403);
  });
});

describe("reviewer inquiry routing", () => {
  it("rejects invalid inquiry IDs", async () => {
    const fixture = makeEnv({ inquiry: makeInquiry() });
    const bad = await handleReviewerApi(req("/reviewer/api/inquiries/not-valid"), fixture.env);
    expect(bad!.status).toBe(400);
    const body = await bad!.json();
    expect(body.error).toBe("invalid_inquiry_id");
  });

  it("rejects an over-long inquiry ID", async () => {
    const fixture = makeEnv({ inquiry: makeInquiry() });
    const longId = "i_" + "a".repeat(101);
    const bad = await handleReviewerApi(req("/reviewer/api/inquiries/" + longId), fixture.env);
    expect(bad!.status).toBe(400);
  });

  it("returns an allowlisted inquiry view without raw targets or callControlId", async () => {
    const fixture = makeEnv({ inquiry: makeInquiry() });
    const response = await handleReviewerApi(req("/reviewer/api/inquiries/i_demo_snapshot"), fixture.env);
    expect(response!.status).toBe(200);
    const body = await response!.json();
    expect(body.inquiry.inquiryId).toBe("i_demo_snapshot");
    expect(body.inquiry.bookingEnabled).toBe(true);
    expect(body.inquiry.channel).toBe("phone_call");
    expect(body.inquiry).not.toHaveProperty("callControlId");
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("call_demo");
    expect(serialized).not.toContain("+13642195149");
    expect(serialized).not.toContain("+19999999999");
  });

  it("returns a 502 when the actor read throws", async () => {
    const fixture = makeEnv();
    fixture.env.INQUIRY = { idFromName: () => ({ getDomain: async () => { throw new Error("wrecked"); } }) } as unknown as ReviewerEnv["INQUIRY"];
    const response = await handleReviewerApi(req("/reviewer/api/inquiries/i_demo_snapshot"), fixture.env);
    expect(response!.status).toBe(502);
    const body = await response!.json();
    expect(body.error).toBe("inquiry_unavailable");
  });
});

describe("reviewer unknown routes", () => {
  // Codex-authored regressions for actual post-commit acknowledgment failures.
  it.each(["flags", "fault"])("acknowledges a three-second %s write within the UI request deadline", async kind => {
    vi.useFakeTimers();
    try {
      const fixture = makeEnv();
      fixture.env.CONFIG.put = async (key, value) => {
        await new Promise(resolve => setTimeout(resolve, 3000));
        fixture.store.set(key, value);
      };
      const path = kind === "flags" ? "/reviewer/api/flags" : "/reviewer/api/inquiries/i_demo_snapshot/fault";
      const body = kind === "flags" ? { booking_enabled: false } : { profile: "off" };
      const work = handleReviewerApi(req(path, { method: "POST", body: JSON.stringify(body) }), fixture.env);
      await vi.advanceTimersByTimeAsync(3001);
      const response = await work;
      expect(response!.status).toBe(200);
      expect(response!.headers.get("cache-control")).toBe("no-store");
      expect(fixture.dump()[kind === "flags" ? "config" : "fault_i_demo_snapshot"]).toMatchObject(kind === "flags" ? { booking_enabled: false } : { profile: "off", expiresAt: 0 });
    } finally { vi.useRealTimers(); }
  });
  it.each(["flags", "fault"])("bounds a stalled %s write without falsely acknowledging success", async kind => {
    vi.useFakeTimers();
    try {
      const fixture = makeEnv();
      fixture.env.CONFIG.put = () => new Promise(() => {});
      const path = kind === "flags" ? "/reviewer/api/flags" : "/reviewer/api/inquiries/i_demo_snapshot/fault";
      const body = kind === "flags" ? { booking_enabled: false } : { profile: "off" };
      const work = handleReviewerApi(req(path, { method: "POST", body: JSON.stringify(body) }), fixture.env);
      await vi.advanceTimersByTimeAsync(5001);
      const response = await work;
      expect(response!.status).toBe(503);
      expect(await response!.json()).toEqual({ error: kind === "flags" ? "config_write_unconfirmed" : "fault_write_unconfirmed" });
      expect(response!.headers.get("cache-control")).toBe("no-store");
      expect(fixture.dump().config).toMatchObject({ booking_enabled: true });
      expect(fixture.store.has("fault_i_demo_snapshot")).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("accepts the pinned public Origin through an internal Edge proxy URL, rejects its private origin", async () => {
    const fixture = makeEnv();
    const request = (origin: string) => new Request("http://worker.internal/reviewer/api/flags", { method: "POST", headers: { authorization: "Bearer " + ADMIN_TOKEN, origin }, body: JSON.stringify({ booking_enabled: true, unexpected: true }) });
    expect((await handleReviewerApi(request(ORIGIN), fixture.env))!.status).toBe(400);
    expect((await handleReviewerApi(request("http://worker.internal"), fixture.env))!.status).toBe(403);
  });
  it("reads current fault expiry rather than assuming no active fault after reload", async () => {
    const fixture = makeEnv();
    fixture.store.set("fault_i_demo_snapshot", JSON.stringify({ profile: "discard_booking_ack", expiresAt: Date.now() + 50000 }));
    const active = await handleReviewerApi(req("/reviewer/api/inquiries/i_demo_snapshot/fault"), fixture.env);
    expect((await active!.json()).armed).toBe(true);
    fixture.store.set("fault_i_demo_snapshot", JSON.stringify({ profile: "discard_booking_ack", expiresAt: Date.now() - 1 }));
    const expired = await handleReviewerApi(req("/reviewer/api/inquiries/i_demo_snapshot/fault"), fixture.env);
    expect(await expired!.json()).toMatchObject({ armed: false, expiresAt: 0 });
  });
  it("rejects extra fields in a fault mutation without writing anything", async () => {
    const fixture = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/inquiries/i_demo_snapshot/fault", { method: "POST", body: JSON.stringify({ profile: "off", extra: true }) }), fixture.env);
    expect(response!.status).toBe(400);
    expect(fixture.store.has("fault_i_demo_snapshot")).toBe(false);
  });
  it("returns 404 (after auth) for unknown reviewer paths", async () => {
    const { env } = makeEnv();
    const response = await handleReviewerApi(req("/reviewer/api/unknown"), env);
    expect(response!.status).toBe(404);
  });

  it("returns null for non-reviewer paths", async () => {
    const { env } = makeEnv();
    const result = await handleReviewerApi(new Request(ORIGIN + "/mcp"), env);
    expect(result).toBeNull();
  });
});
