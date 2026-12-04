// Phase 6 reviewer HTTP handlers. Protected same-origin admin workspace served
// from the existing tools-api Edge Function. All protected responses carry
// cache-control: no-store and never set a CORS allow-origin header.
//
// Boundaries: this module only reads governed data (CRM snapshot via the
// authoritative CRM_ADMIN_TOKEN proxy, InquiryActor getDomain reads, and the
// CONFIG KV) and writes the operator-controlled booking flag or scoped fault.
// It never mutates actor state, domain rules, bookings, confirmations or the
// assistant config.

import { verifyBearer } from "../../shared/auth";
import { within } from "../../shared/deadline";
import { dependencyFailure, type DependencyFailure } from "../../shared/dependency-failure";
import { CRM_BASE_URL, TOOLS_BASE_URL } from "../../shared/platform";
import {
  projectCrmStatus,
  projectInquiry,
  projectSnapshot,
  ReviewerShapeError,
} from "./reviewer-projection";

export interface ReviewerInquiryNamespace {
  idFromName(name: string): { getDomain(): Promise<unknown> };
}
export interface ReviewerConfigKv {
  get<T = unknown>(key: string, opts: { type: "json" }): Promise<T | null>;
  put?(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}
export interface ReviewerEnv {
  INQUIRY: ReviewerInquiryNamespace;
  CONFIG: ReviewerConfigKv;
}
export interface ReviewerDeps {
  fetcher?: typeof fetch;
  crmBaseUrl?: string;
  crmDeadlineMs?: number;
}

const INQUIRY_ID = /^i_[A-Za-z0-9_-]{1,100}$/;
const CONFIG_KEY = "config";
const DEFAULT_CRM_DEADLINE_MS = 2500;
// Codex correction: writes can commit after the old read-sized deadline.
// Leave room inside the reviewer's eight-second total request deadline.
const CONFIG_WRITE_DEADLINE_MS = 5000;
const FAULT_TTL = 180;

function secureJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function authAdmin(req: Request): boolean {
  const token = process.env.ADMIN_TOKEN;
  const result = verifyBearer(req.headers.get("authorization"), [{ token, scope: "admin" }]);
  return result.ok && result.scope === "admin";
}

function sameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  // Edge proxies can expose an internal req.url origin. Pin the public deployment
  // instead of trusting Host/X-Forwarded-* or relaxing the browser Origin check.
  return origin === TOOLS_BASE_URL;
}

async function readConfig(env: ReviewerEnv): Promise<{ ok: true; value: Record<string, unknown> | null } | { ok: false; issue: DependencyFailure }> {
  try {
    const value = await within(env.CONFIG.get<Record<string, unknown>>(CONFIG_KEY, { type: "json" }), 2500);
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.booking_enabled === "boolean") {
      return { ok: true, value };
    }
    return { ok: false, issue: { code: "invalid_config" } };
  } catch (error) {
    return { ok: false, issue: dependencyFailure(error) };
  }
}

function mutationBody(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object);
  if (keys.length !== 1 || keys[0] !== "booking_enabled") return null;
  if (typeof object.booking_enabled !== "boolean") return null;
  return object;
}

async function crmGet(path: string, deps: ReviewerDeps): Promise<{ ok: true; data: unknown } | { ok: false; error: string; status: number }> {
  const secret = process.env.CRM_ADMIN_TOKEN;
  if (!secret) return { ok: false, error: "reviewer_not_configured", status: 503 };
  const fetcher = deps.fetcher ?? fetch;
  const base = deps.crmBaseUrl ?? CRM_BASE_URL;
  const deadline = deps.crmDeadlineMs ?? DEFAULT_CRM_DEADLINE_MS;
  const underlying = (async () => {
    const response = await fetcher(base + path, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(deadline) });
    if (!response.ok) return { ok: false, error: "crm_error", status: 502 } as const;
    return { ok: true, data: await response.json() } as const;
  })();
  underlying.catch(() => undefined);
  try {
    return await within(underlying, deadline);
  } catch (error) {
    if (error instanceof Error && error.message === "dependency deadline") {
      return { ok: false, error: "crm_timeout", status: 504 };
    }
    return { ok: false, error: "crm_unavailable", status: 503 };
  }
}

async function snapshotResponse(deps: ReviewerDeps): Promise<Response> {
  const result = await crmGet("/snapshot", deps);
  if (!result.ok) return secureJson({ error: result.error }, result.status);
  try {
    return secureJson(projectSnapshot(result.data));
  } catch (error) {
    if (error instanceof ReviewerShapeError) return secureJson({ error: "crm_bad_shape" }, 502);
    return secureJson({ error: "crm_bad_shape" }, 502);
  }
}

async function statusResponse(deps: ReviewerDeps): Promise<Response> {
  const result = await crmGet("/status", deps);
  if (!result.ok) return secureJson({ error: result.error }, result.status);
  try {
    return secureJson(projectCrmStatus(result.data));
  } catch (error) {
    if (error instanceof ReviewerShapeError) return secureJson({ error: "crm_bad_shape" }, 502);
    return secureJson({ error: "crm_bad_shape" }, 502);
  }
}

async function flagsGetResponse(env: ReviewerEnv): Promise<Response> {
  const config = await readConfig(env);
  if (!config.ok) return secureJson({ booking_enabled: false, config_ok: false, dependencyError: config.issue }, 503);
  const value = config.value;
  const valid = value !== null && typeof value.booking_enabled === "boolean";
  return secureJson({ booking_enabled: valid && value!.booking_enabled === true, config_ok: valid }, 200);
}

async function flagsPostResponse(req: Request, env: ReviewerEnv): Promise<Response> {
  if (!sameOrigin(req)) return secureJson({ error: "forbidden_origin" }, 403);
  const put = env.CONFIG?.put;
  if (!put) return secureJson({ error: "flags_control_unavailable" }, 503);
  const body = await req.json().catch(() => null);
  const parsed = mutationBody(body);
  if (!parsed) return secureJson({ error: "invalid_fields" }, 400);
  const config = await readConfig(env);
  if (!config.ok) return secureJson({ error: "config_malformed" }, 409);
  const next = { ...(config.value ?? {}), booking_enabled: parsed.booking_enabled };
  try {
    await within(put.call(env.CONFIG, CONFIG_KEY, JSON.stringify(next)), CONFIG_WRITE_DEADLINE_MS);
  } catch {
    return secureJson({ error: "config_write_unconfirmed" }, 503);
  }
  return secureJson({ ok: true, booking_enabled: parsed.booking_enabled, config_ok: true });
}

async function inquiryResponse(id: string, env: ReviewerEnv): Promise<Response> {
  if (!INQUIRY_ID.test(id)) return secureJson({ error: "invalid_inquiry_id" }, 400);
  let raw: unknown;
  try {
    raw = await within(env.INQUIRY.idFromName(id).getDomain(), 2500);
  } catch {
    return secureJson({ error: "inquiry_unavailable" }, 502);
  }
  try {
    return secureJson(projectInquiry(raw));
  } catch (error) {
    if (error instanceof ReviewerShapeError) return secureJson({ error: "inquiry_bad_shape" }, 502);
    return secureJson({ error: "inquiry_bad_shape" }, 502);
  }
}

async function faultResponse(req: Request, env: ReviewerEnv, id: string): Promise<Response> {
  if (!INQUIRY_ID.test(id)) return secureJson({ error: "invalid_inquiry_id" }, 400);
  if (!sameOrigin(req)) return secureJson({ error: "forbidden_origin" }, 403);
  const put = env.CONFIG?.put;
  if (!put) return secureJson({ error: "fault_control_unavailable" }, 503);
  const body = (await req.json().catch(() => null)) as { profile?: unknown } | null;
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 || (body.profile !== "discard_booking_ack" && body.profile !== "off")) {
    return secureJson({ error: "invalid_fault_profile" }, 400);
  }
  const profile = body.profile as "discard_booking_ack" | "off";
  const expiresAt = profile === "off" ? 0 : Date.now() + FAULT_TTL * 1000;
  try {
    await within(put.call(env.CONFIG, `fault_${id}`, JSON.stringify({ profile, expiresAt }), { expirationTtl: FAULT_TTL }), CONFIG_WRITE_DEADLINE_MS);
  } catch {
    return secureJson({ error: "fault_write_unconfirmed" }, 503);
  }
  return secureJson({ armed: profile !== "off", profile, expiresAt });
}

/** Route a reviewer API request. Returns null when the path is not a reviewer route. */
export async function handleReviewerApi(req: Request, env: ReviewerEnv, deps: ReviewerDeps = {}): Promise<Response | null> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return null;
  }
  if (!url.pathname.startsWith("/reviewer/api/")) return null;
  if (!authAdmin(req)) return secureJson({ error: "unauthorized" }, 401);
  const method = req.method;
  const path = url.pathname;
  if (path === "/reviewer/api/session" && method === "GET") return secureJson({ authenticated: true });
  if (path === "/reviewer/api/snapshot" && method === "GET") return snapshotResponse(deps);
  if (path === "/reviewer/api/status" && method === "GET") return statusResponse(deps);
  if (path === "/reviewer/api/flags" && method === "GET") return flagsGetResponse(env);
  if (path === "/reviewer/api/flags" && method === "POST") return flagsPostResponse(req, env);
  const inquiry = path.match(/^\/reviewer\/api\/inquiries\/([^/]+)$/);
  if (inquiry && method === "GET") {
    let id: string;
    try {
      id = decodeURIComponent(inquiry[1]!);
    } catch {
      return secureJson({ error: "invalid_inquiry_id" }, 400);
    }
    return inquiryResponse(id, env);
  }
  const fault = path.match(/^\/reviewer\/api\/inquiries\/([^/]+)\/fault$/);
  if (fault && method === "GET") {
    let id: string;
    try { id = decodeURIComponent(fault[1]!); } catch { return secureJson({ error: "invalid_inquiry_id" }, 400); }
    if (!INQUIRY_ID.test(id)) return secureJson({ error: "invalid_inquiry_id" }, 400);
    try {
      const value = await within(env.CONFIG.get<{ profile: string; expiresAt: number }>("fault_" + id, { type: "json" }), 2500);
      const armed = value?.profile === "discard_booking_ack" && Number.isFinite(value.expiresAt) && value.expiresAt > Date.now();
      return secureJson({ armed, profile: armed ? value!.profile : "off", expiresAt: armed ? value!.expiresAt : 0 });
    } catch { return secureJson({ error: "fault_status_unavailable" }, 503); }
  }
  if (fault && method === "POST") {
    let id: string;
    try {
      id = decodeURIComponent(fault[1]!);
    } catch {
      return secureJson({ error: "invalid_inquiry_id" }, 400);
    }
    return faultResponse(req, env, id);
  }
  return secureJson({ error: "not_found" }, 404);
}
