// tools-api: owns the InquiryActor, serves the MCP HTTP server, hosts the
// reviewer landing UI, and exposes admin verification endpoints.
//
// Architecture ownership: tools-api owns the InquiryActor class. context-api
// declares the same actor type as a reference and ships no class.

export { InquiryActor } from "./inquiry-actor";

import {
  type ActorNamespace,
  type ActorStub,
  type IdFromNameOptions,
} from "@telnyx/edge-runtime";
import type { InquiryActor } from "./inquiry-actor";
import { verifyCredential } from "../../shared/token";
import { verifyBearer } from "../../shared/auth";
import { ASSISTANT_ID, MCP_AUDIENCE, TOOLS_BASE_URL } from "../../shared/platform";
import { DOMAIN_TOOLS } from "../../shared/tool-definitions";
import { runDomainTool, type ConfigKv } from "./domain-tools";
import type { ToolName } from "../../shared/domain/contracts";
import {
  err,
  isJsonRpcRequest,
  ok,
  PROTOCOL_VERSION,
  SERVER_INFO,
  toolErrorResult,
  toolListResult,
  toolTextResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "../../shared/json-rpc";
import { handleReviewerApi } from "./reviewer-handlers";
import { reviewerPage } from "./reviewer-ui";
import { operationalStatus } from "./operational-status";
import { logEvent, correlation, observeHttp } from "../../shared/observability";
import { within } from "../../shared/deadline";

type InquiryStub = ActorStub &
  Pick<InquiryActor, "initialize" | "recordToolAccess" | "getStatus" | "getAudit" | "getDomain" | "execute" | "probe" | "getMaintenanceStatus" | "requestMaintenance" | "getMaintenanceFixtureStatus" | "exerciseMaintenanceFixture">;

interface InquiryNamespace extends ActorNamespace {
  idFromName(name: string, options?: IdFromNameOptions): InquiryStub;
}

interface Env {
  INQUIRY: InquiryNamespace;
  CONFIG: ConfigKv;
}

const SERVICE_TOOL = "get_service_status";

/** Canonical inquiry id shape for Phase 7 hosted fixture inquiries. Full-match only. */
const FIXTURE_IID_RE = /^i_phase7test_[a-f0-9]{24}$/;

/** Exact allowlist of fixture actions accepted on the admin POST route. */
const ALLOWED_FIXTURE_ACTIONS = new Set<string>(["hold", "resume", "seed_retention", "lose_archive_ack", "seed_callback", "wake_retention", "duplicate"]);

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function getSecret(name: string): string | undefined {
  return process.env[name];
}

function authAdmin(req: Request): boolean {
  const tok = getSecret("ADMIN_TOKEN");
  const res = verifyBearer(req.headers.get("authorization"), [{ token: tok, scope: "admin" }]);
  return res.ok && res.scope === "admin";
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function noStore(): Record<string, string> { return { "cache-control": "no-store" }; }

function sameOriginAdmin(req: Request): boolean {
  // Pin to the public deployment; never trust forwarded Host headers or internal req.url origin.
  return req.headers.get("origin") === TOOLS_BASE_URL;
}

function htmlPage(): Response {
  return reviewerPage();
}

function notFound(): Response {
  return new Response("not found", { status: 404 });
}

function extractBearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

/** Handle one JSON-RPC request. Returns a response object, or null for notifications. */
async function handleRpc(req: JsonRpcRequest, _env: Env): Promise<JsonRpcResponse | null> {
  switch (req.method) {
    case "initialize":
      return ok(req.id ?? null, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "notifications/initialized":
      // notification: no response
      return null;
    case "tools/list":
      return ok(req.id ?? null, toolListResult());
    default:
      return err(req.id ?? null, -32601, "method not found: " + req.method);
  }
}

async function handleMcp(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  }
  const raw = await req.text();
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(err(null, -32700, "parse error"), 400);
  }

  const bearer = extractBearer(req);
  const key = getSecret("MCP_TOKEN_KEY");

  const handleOne = async (item: unknown): Promise<JsonRpcResponse | null> => {
    if (!isJsonRpcRequest(item)) {
      return err((item as { id?: unknown })?.id ?? null, -32600, "invalid request");
    }
    const r = item as JsonRpcRequest;
    // tools/call uses the HTTP Authorization header as the per-call credential.
    if (r.method === "tools/call") {
      if (!key || !bearer) {
        logEvent("tools-api", "tool_result", { outcome: "unauthorized" });
        return err(r.id ?? null, -32001, !key ? "server not configured: signing key missing" : "unauthorized: missing credential");
      }
      const v = verifyCredential(bearer, key, nowSec(), { audience: MCP_AUDIENCE, assistantId: ASSISTANT_ID });
      if (!v.ok) {
        logEvent("tools-api", "tool_result", { outcome: "unauthorized" });
        return err(r.id ?? null, -32001, "unauthorized: " + v.reason);
      }
      const params = (r.params ?? {}) as { name?: string; arguments?: unknown };
      if (params.name !== SERVICE_TOOL && !DOMAIN_TOOLS.some(t => t.name === params.name)) {
        return ok(r.id ?? null, toolErrorResult("unknown tool: " + String(params.name)));
      }
      // Fail closed: if the actor call throws, return an error tool result
      // so a stale success cannot survive in the workflow variables.
      let accesses = 0;
      try {
        const stub = env.INQUIRY.idFromName(v.payload.iid);
        const rec = await stub.recordToolAccess(params.name!, nowSec(), v.payload);
        accesses = rec.accessCount;
      } catch (e) {
        logEvent("tools-api", "tool_result", { tool: params.name, inquiry_id: v.payload.iid, call_ref: correlation(v.payload.cid), outcome: "error" });
        return ok(
          r.id ?? null,
          toolTextResult(
            JSON.stringify({ status: "error", booking_enabled: false, accesses: 0, ready: false }),
            true,
          ),
        );
      }
      if (params.name !== SERVICE_TOOL) {
        const result = await runDomainTool(params.name as ToolName, params.arguments ?? {}, { actor: env.INQUIRY.idFromName(v.payload.iid), credential: v.payload, config: env.CONFIG });
        return ok(r.id ?? null, toolTextResult(JSON.stringify(result)));
      }
      const out = {
        status: "ok",
        booking_enabled: !!v.payload.be,
        accesses,
        ready: true,
      };
      logEvent("tools-api", "tool_result", { tool: SERVICE_TOOL, inquiry_id: v.payload.iid, call_ref: correlation(v.payload.cid), outcome: "ok" });
      return ok(r.id ?? null, toolTextResult(JSON.stringify(out)));
    }
    return handleRpc(r, env);
  };

  if (Array.isArray(payload)) {
    const out: JsonRpcResponse[] = [];
    for (const item of payload) {
      const r = await handleOne(item);
      if (r) out.push(r);
    }
    // If the whole batch was notifications, respond 202 with no body.
    if (out.length === 0) return new Response(null, { status: 202 });
    return json(out);
  }

  const r = await handleOne(payload);
  if (r === null) return new Response(null, { status: 202 }); // single notification
  return json(r);
}

async function handleRequest(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (["/health/ready", "/health/readiness", "/admin/probe", "/admin/observability"].includes(url.pathname)) {
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      return operationalStatus(req, env);
    }
    if (url.pathname === "/health/live" || url.pathname === "/health/liveness" || url.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }

    if (url.pathname === "/" || url.pathname === "/ui") {
      return htmlPage();
    }

    // Phase 6 reviewer workspace API (protected by ADMIN_TOKEN, no CORS).
    {
      try {
        const reviewerResponse = await handleReviewerApi(req, env);
        if (reviewerResponse) return reviewerResponse;
      } catch {
        if (url.pathname.startsWith("/reviewer/api/")) return new Response(JSON.stringify({ error: "reviewer_unavailable" }), { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } });
        throw new Error("Unexpected reviewer routing failure");
      }
    }

    if (url.pathname === "/mcp") {
      return handleMcp(req, env);
    }

    // Admin verification endpoints (protected by ADMIN_TOKEN).
    const adminMatch = url.pathname.match(/^\/admin\/inquiries\/([^/]+)(?:\/(access|audit|domain|fault|maintenance|fixture))?$/);
    if (adminMatch) {
      // Auth failures must never be cached on admin routes.
      if (!authAdmin(req)) return json({ error: "unauthorized" }, 401, noStore());
      // Validate the canonical inquiry ID shape BEFORE materializing an actor
      // stub via idFromName. A malformed id is rejected without touching the
      // actor namespace.
      const INQUIRY_ID_RE_ADMIN = /^i_[A-Za-z0-9_-]{1,100}$/;
      const id = adminMatch[1] as string;
      if (!INQUIRY_ID_RE_ADMIN.test(id)) return json({ error: "invalid_inquiry_id" }, 400, noStore());
      const sub = adminMatch[2];
      // For the fixture subroute, enforce the strict Phase 7 fixture id shape
      // BEFORE materializing an actor stub via idFromName so a non-fixture id
      // never touches the actor namespace.
      if (sub === "fixture" && !FIXTURE_IID_RE.test(id)) return json({ error: "invalid_inquiry_id" }, 400, noStore());
      const stub = env.INQUIRY.idFromName(id);
      if (sub === "fault" && req.method === "GET") return json(await env.CONFIG.get("fault_" + id, { type: "json" }));
      if (sub === "fault" && req.method === "POST") {
        if (!/^[A-Za-z0-9_-]{1,120}$/.test(id) || !env.CONFIG?.put) return json({ error: "fault control unavailable" }, 503);
        const body = await req.json().catch(() => null) as { profile?: unknown } | null;
        if (body?.profile !== "discard_booking_ack" && body?.profile !== "off") return json({ error: "invalid fault profile" }, 400);
        const expiresAt = body.profile === "off" ? 0 : Date.now() + 180_000;
        await env.CONFIG.put("fault_" + id, JSON.stringify({ profile: body.profile, expiresAt }), { expirationTtl: 180 });
        return json({ armed: body.profile !== "off", profile: body.profile, expiresAt });
      }
      if (sub === "maintenance") {
        const INQUIRY_ID_RE = /^i_[A-Za-z0-9_-]{1,100}$/;
        if (!INQUIRY_ID_RE.test(id)) return json({ error: "invalid_inquiry_id" }, 400, noStore());
        // Unsupported maintenance method yields 405 no-store; GET/POST handled below.
        if (req.method !== "GET" && req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "GET,POST", "cache-control": "no-store" } });
        if (req.method === "GET") {
          // Read-only safe projection. No bytes, hashes, contacts or SDK errors.
          try {
            const status = await within(stub.getMaintenanceStatus(), 2500);
            return json({ inquiryId: id, maintenance: status }, 200, noStore());
          } catch {
            return json({ error: "maintenance_unavailable" }, 503, noStore());
          }
        }
        if (req.method === "POST") {
          // Scoped same-origin operator action. Only accepts { action: "export" | "prune" }.
          if (!sameOriginAdmin(req)) return json({ error: "forbidden_origin" }, 403, noStore());
          let parsed: unknown;
          try { parsed = await req.json(); } catch { return json({ error: "invalid_action" }, 400, noStore()); }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "invalid_action" }, 400, noStore());
          const body = parsed as Record<string, unknown>;
          if (Object.keys(body).length !== 1 || typeof body.action !== "string") return json({ error: "invalid_action" }, 400, noStore());
          if (body.action !== "export" && body.action !== "prune") return json({ error: "invalid_action" }, 400, noStore());
          try {
            const result = await within(stub.requestMaintenance(body.action), 2500);
            return json({ inquiryId: id, accepted: result.accepted, reason: result.reason }, 200, noStore());
          } catch {
            return json({ error: "maintenance_unavailable" }, 503, noStore());
          }
        }
      }
      if (sub === "fixture") {
        // Strict fixture id shape is already validated before stub creation above.
        if (req.method !== "GET" && req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "GET,POST", "cache-control": "no-store" } });
        if (req.method === "GET") {
          // Read-only safe fixture status. The actor returns bounded fields and
          // rejects nonfixtures; surface the projection directly so the
          // runtimeBootMarker sits at the response root.
          try {
            const status = await within(stub.getMaintenanceFixtureStatus(), 2500);
            return json(status, 200, noStore());
          } catch {
            return json({ error: "fixture_unavailable" }, 503, noStore());
          }
        }
        // POST: scoped same-origin operator action. Exact { action: string }
        // allowlist only. Arrays, extra fields, or unknown actions yield 400.
        if (!sameOriginAdmin(req)) return json({ error: "forbidden_origin" }, 403, noStore());
        let parsed: unknown;
        try { parsed = await req.json(); } catch { return json({ error: "invalid_action" }, 400, noStore()); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "invalid_action" }, 400, noStore());
        const body = parsed as Record<string, unknown>;
        if (Object.keys(body).length !== 1 || typeof body.action !== "string") return json({ error: "invalid_action" }, 400, noStore());
        if (!ALLOWED_FIXTURE_ACTIONS.has(body.action)) return json({ error: "invalid_action" }, 400, noStore());
        try {
          // The actor rejects nonfixtures with a fixed error; preserve that as
          // a 503 fixture_unavailable without leaking arbitrary error text.
          const result = await within(stub.exerciseMaintenanceFixture(body.action), 2500);
          const out: Record<string, unknown> = { accepted: result.accepted, reason: result.reason };
          if (typeof result.callbackOperationId === "string") out.callbackOperationId = result.callbackOperationId;
          return json(out, 200, noStore());
        } catch {
          return json({ error: "fixture_unavailable" }, 503, noStore());
        }
      }
      if (sub === "domain" && req.method === "GET") return json(await stub.getDomain());
      if (sub === "audit" && req.method === "GET") {
        return json({ inquiryId: id, audit: await stub.getAudit() });
      }
      if (sub === "access" && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { tool?: string; at?: number };
        const tool = body.tool ?? "manual:access";
        const at = typeof body.at === "number" ? body.at : nowSec();
        const r = await stub.recordToolAccess(tool, at);
        return json({ inquiryId: id, ...r });
      }
      if (!sub && req.method === "GET") {
        return json(await stub.getStatus());
      }
      if (!sub && req.method === "POST") {
        // Admin initialize for tests. The audit source is "tools-api:admin" so
        // an admin-created inquiry cannot masquerade as a signed-webhook call.
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const b = {
          inquiryId: id,
          assistantId: (body.assistantId as string) ?? null,
          agentTarget: (body.agentTarget as string) ?? null,
          endUserTarget: (body.endUserTarget as string) ?? null,
          callControlId: (body.callControlId as string) ?? null,
          channel: (body.channel as string) ?? null,
          bookingEnabled: body.bookingEnabled === true,
          createdAt: typeof body.createdAt === "number" ? body.createdAt : nowSec(),
        };
        const r = await stub.initialize(b, "tools-api:admin");
        return json({ source: "tools-api:admin", ...r });
      }
    }

    return notFound();
}
export default { fetch: (req: Request, env: Env) => observeHttp("tools-api", () => handleRequest(req, env)) };
