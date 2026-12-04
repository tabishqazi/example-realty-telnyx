// context-api: the dynamic-context initialization webhook for the assistant.
//
// Responsibilities (Phase 0): verify the Telnyx Ed25519 signature on the raw
// body, validate call identity (phone calls require call_control_id), read
// KV feature flags with conservative fail-closed defaults, initialize the
// shared InquiryActor (reference binding, no class), and return the per-call
// MCP credential encrypted through encrypted_dynamic_variables (delivered
// decrypted to tools-api as Bearer).
//
// Ownership: context-api REFERENCES InquiryActor; tools-api OWNS the class.
// A model-supplied inquiry id cannot grant access: the credential is signed
// with MCP_TOKEN_KEY, which the model never sees.
//
// Fail-closed policy: if the signature is invalid, call identity is missing,
// KV is unavailable, or the actor cannot be initialized, the response returns
// conservative defaults (booking_enabled=false, service_ready=false) and no
// encrypted credential, so the assistant routes to a safe fallback rather than
// accessing unscoped data.

import {
  type ActorNamespace,
  type ActorStub,
  type IdFromNameOptions,
} from "@telnyx/edge-runtime";
import type { CallBinding, InquiryStatus } from "../../shared/types";
import { verifyTelnyxSignature } from "../../shared/webhook";
import { signCredential } from "../../shared/token";
import { encryptCredential } from "../../shared/encrypt";
import { validateCallIdentity, type InitPayload } from "../../shared/identity";
import { verifyBearer } from "../../shared/auth";
import { ASSISTANT_ID, MCP_AUDIENCE } from "../../shared/platform";
import { within } from "../../shared/deadline";
import { logEvent, correlation, observeHttp } from "../../shared/observability";
import { dependencyFailure, type DependencyFailure } from "../../shared/dependency-failure";

type InquiryStub = ActorStub & {
  initialize(b: CallBinding, source: string): Promise<{ inquiryId: string; alreadyInitialized: boolean; accessCount: number }>;
  getStatus(): Promise<InquiryStatus>;
  probe(): Promise<{ available: true }>;
};

interface InquiryNamespace extends ActorNamespace {
  idFromName(name: string, options?: IdFromNameOptions): InquiryStub;
}

interface KvGetOpts {
  type?: "json" | "text";
}

interface KvNamespace {
  get<T = string>(key: string, opts?: KvGetOpts): Promise<T | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

interface Env {
  INQUIRY: InquiryNamespace;
  CONFIG: KvNamespace;
}

interface AppConfig {
  booking_enabled: boolean;
  agency_name?: string;
  timezone?: string;
}

const CREDENTIAL_TTL_SECONDS = 3600;

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function headersToObject(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** Conservative fail-closed response: no credential, booking disabled. */
function safeFallback(reason: string, status = 200): Response {
  logEvent("context-api", "context_init", { outcome: "unavailable", reason, booking_enabled: false, credential_prepared: false });
  return json(
    {
      dynamic_variables: {
        booking_enabled: "false",
        service_ready: "false",
      },
      encrypted_dynamic_variables: {},
    },
    status,
  );
}

async function handleInit(req: Request, env: Env): Promise<Response> {
  const started = performance.now();
  const timings: Record<string, number> = {};
  const raw = await req.text();
  const headers = headersToObject(req);
  const pubKey = process.env.TELNYX_PUBLIC_KEY;

  // 1. Verify signature against the exact raw body. Fail closed on any error.
  const sig = await verifyTelnyxSignature(raw, headers, pubKey ?? "", nowSec());
  timings.signature_ms = Math.round(performance.now() - started);
  if (!sig.ok) {
    return json({ error: "invalid signature", reason: sig.reason }, 401);
  }

  // 2. Parse the event envelope.
  let event: { data?: { id?: string; event_type?: string; payload?: InitPayload } };
  try {
    event = JSON.parse(raw) as typeof event;
  } catch {
    return safeFallback("invalid-json", 400);
  }

  const payload = event.data?.payload ?? {};
  const eventType = event.data?.event_type;

  // Other event types (if ever configured) are acknowledged without state.
  if (eventType !== "assistant.initialization") {
    return safeFallback("non-init-event");
  }

  // 3. Validate call identity. Phone calls require call_control_id; other
  //    channels do not receive per-call state in Phase 0 (fail closed).
  const identity = validateCallIdentity(payload, ASSISTANT_ID);
  if (!identity.ok) {
    return safeFallback(identity.reason);
  }

  // 4. Read KV feature flags / config. Fail closed: KV read failure or a
  //    missing/malformed config leaves booking ENABLED false.
  let bookingEnabled = false;
  const configStart = performance.now();
  try {
    const cfg = await within(env.CONFIG.get<AppConfig>("config", { type: "json" }), 2000);
    if (cfg && typeof cfg.booking_enabled === "boolean") {
      bookingEnabled = cfg.booking_enabled;
    } else return safeFallback("config-malformed");
  } catch {
    return safeFallback("config-unavailable-or-deadline");
  }
  timings.config_ms = Math.round(performance.now() - configStart);

  const binding: CallBinding = {
    inquiryId: identity.inquiryId,
    assistantId: identity.assistantId,
    agentTarget: identity.agentTarget,
    endUserTarget: identity.endUserTarget,
    callControlId: identity.callControlId,
    channel: identity.channel,
    bookingEnabled,
    createdAt: nowSec(),
  };

  // 5. Initialize the shared InquiryActor (owned by tools-api). If the actor
  //    call fails, fail closed rather than issuing a credential for unscoped
  //    state.
  let init: { inquiryId: string; alreadyInitialized: boolean; accessCount: number };
  const actorStart = performance.now();
  try {
    init = await within(env.INQUIRY.idFromName(identity.inquiryId).initialize(binding, "context-api"), 2000);
  } catch {
    return safeFallback("actor-initialize-failed");
  }
  timings.actor_ms = Math.round(performance.now() - actorStart);

  // 6. Build and deliver the per-call MCP credential. Both keys must be
  //    present; otherwise no credential is issued (service_ready=false).
  const signingKey = process.env.MCP_TOKEN_KEY;
  const encKey = process.env.MCP_ENC_KEY;
  const encrypted: Record<string, string> = {};
  if (!signingKey || !encKey) return safeFallback("credential-keys-missing");
  try {
    const token = signCredential(
      {
        v: 1,
        iid: identity.inquiryId,
        agt: identity.agentTarget,
        be: bookingEnabled,
        iat: nowSec(),
        exp: nowSec() + CREDENTIAL_TTL_SECONDS,
        aud: MCP_AUDIENCE,
        aid: ASSISTANT_ID,
        cid: identity.callControlId,
      },
      signingKey,
    );
    encrypted.mcp_token = encryptCredential(token, encKey);
  } catch { return safeFallback("credential-prepare-failed"); }

  logEvent("context-api", "context_init", {
      inquiry_id: identity.inquiryId,
      call_ref: correlation(identity.callControlId),
      already_initialized: init.alreadyInitialized,
      booking_enabled: bookingEnabled,
      credential_prepared: Boolean(encrypted.mcp_token),
      duration_ms: Math.round(performance.now() - started),
      ...timings,
      outcome: "ok",
    });

  return json(
    {
      dynamic_variables: {
        booking_enabled: bookingEnabled ? "true" : "false",
        service_ready: encrypted.mcp_token ? "true" : "false",
      },
      encrypted_dynamic_variables: encrypted,
    },
    200,
  );
}

async function handleRequest(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (["/admin/probe", "/health/ready", "/health/readiness"].includes(url.pathname)) {
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      const auth = verifyBearer(req.headers.get("authorization"), [{ token: process.env.ADMIN_TOKEN, scope: "admin" }]);
      if (!auth.ok) return json({ error: "unauthorized" }, 401);
      const start = performance.now();
      const dependencyErrors: Record<string, DependencyFailure> = {};
      const checks = { kv: "pending", shared_actor: "pending" };
      async function checked<T>(key: keyof typeof checks, work: Promise<T>): Promise<T> {
        try { const value = await work; checks[key] = "ok"; return value; }
        catch (error) { checks[key] = "unavailable"; dependencyErrors[key] = dependencyFailure(error); throw new Error("dependency"); }
      }
      try {
        const [cfg, actor] = await within(Promise.all([
          checked("kv", env.CONFIG.get<AppConfig>("config", { type: "json" })),
          checked("shared_actor", env.INQUIRY.idFromName("i_dependency_probe").probe()),
        ]), 2500);
        if (!cfg || typeof cfg.booking_enabled !== "boolean") dependencyErrors.kv = { code: "invalid_config" };
        if (!cfg || typeof cfg.booking_enabled !== "boolean" || actor.available !== true || !process.env.MCP_TOKEN_KEY || !process.env.MCP_ENC_KEY || !process.env.TELNYX_PUBLIC_KEY) throw new Error("configuration unavailable");
        const response = json({ ready: true, kv: "ok", shared_actor: "ok", duration_ms: Math.round(performance.now() - start) });
        response.headers.set("cache-control", "no-store");
        return response;
      } catch (error) {
        if (error instanceof Error && error.message === "dependency deadline") for (const key of Object.keys(checks) as Array<keyof typeof checks>) if (checks[key] === "pending") dependencyErrors[key] = { code: "deadline" };
        return json({ ready: false, dependencies: checks, dependencyErrors, duration_ms: Math.round(performance.now() - start) }, 503);
      }
    }
    if (
      url.pathname === "/health/live" ||
      url.pathname === "/health/liveness" ||
      url.pathname === "/health"
    ) {
      return new Response("ok", { status: 200 });
    }
    if (url.pathname === "/init") {
      return handleInit(req, env);
    }
    if (url.pathname === "/" || url.pathname === "/info") {
      return json({
        service: "context-api",
        role: "dynamic-context initialization webhook",
        init: "POST /init",
        health: "/health/live",
      });
    }
    return new Response("not found", { status: 404 });
}
export default { fetch: (req: Request, env: Env) => observeHttp("context-api", () => handleRequest(req, env)) };
