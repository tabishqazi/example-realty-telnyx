export { DemoCRMActor } from "./demo-crm-actor";
import { type ActorNamespace, type ActorStub, type IdFromNameOptions } from "@telnyx/edge-runtime";
import type { DemoCRMActor } from "./demo-crm-actor";
import { verifyBearer } from "../../shared/auth";
import { DomainError, onlyKeys, parseRequirements, parseToolInput, record, text } from "../../shared/domain/contracts";
import { within } from "../../shared/deadline";
import { observeHttp } from "../../shared/observability";
type CrmStub = ActorStub & Pick<DemoCRMActor, "seed" | "getStatus" | "search" | "property" | "availability" | "slot" | "book" | "operation" | "callback" | "snapshot" | "reset">;
interface CrmNamespace extends ActorNamespace { idFromName(name: string, options?: IdFromNameOptions): CrmStub }
interface Env { CRM: CrmNamespace }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
async function handleRequest(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url), path = url.pathname;
    if (["/health/live", "/health/liveness", "/health"].includes(path)) return new Response("ok");
    if (path === "/" || path === "/info") return json({ service: "demo-crm-api", role: "DemoCRMActor owner" });
    const auth = verifyBearer(req.headers.get("authorization"), [{ token: process.env.CRM_ADMIN_TOKEN, scope: "admin" }, { token: process.env.CRM_SERVICE_TOKEN, scope: "service" }]);
    if (["/health/ready", "/health/readiness"].includes(path)) {
      if (!auth.ok) return json({ error: "unauthorized" }, 401);
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      try {
        if (!process.env.CRM_SERVICE_TOKEN || !process.env.CRM_ADMIN_TOKEN) throw new Error("configuration");
        const status = await within(env.CRM.idFromName("example-realty").getStatus(), 2500);
        if (!status.agency || !status.epoch) throw new Error("not seeded");
        return json({ ready: true, crm_actor: "ok" });
      } catch { return json({ ready: false }, 503); }
    }
    if (path === "/status" && req.method === "GET") return json(await env.CRM.idFromName("example-realty").getStatus());
    if (!auth.ok) return json({ error: "unauthorized" }, 401);
    const testAgency = req.headers.get("x-demo-agency");
    if (testAgency && (auth.scope !== "admin" || !/^check_[a-f0-9]{12}$/.test(testAgency))) return json({ error: "unauthorized" }, 403);
    const stub = env.CRM.idFromName(testAgency ?? "example-realty");
    try {
      if (req.method === "POST" && ["/seed", "/reset"].includes(path) && auth.scope !== "admin") return json({ error: "forbidden" }, 403);
      if (path === "/seed" && req.method === "POST") {
        const o = record(await req.json()); onlyKeys(o, ["agency"]); return json(await stub.seed(o.agency === undefined ? "Example Realty" : text(o.agency, "agency")));
      }
      if (path === "/reset" && req.method === "POST") return json(await stub.reset(), 409);
      if (path === "/visits" && req.method === "POST") return json({ error: "Use the guarded booking API" }, 410);
      if (path === "/properties" && req.method === "POST") {
        const input = record(await req.json()); onlyKeys(input, ["requirements"]); return json(await stub.search(parseRequirements(input.requirements)));
      }
      const property = path.match(/^\/properties\/([^/]+)$/);
      if (property && req.method === "GET") { const result = await stub.property(decodeURIComponent(property[1]!)); return result ? json(result) : json({ error: "not found" }, 404); }
      if (path === "/slots" && req.method === "GET") {
        const input = parseToolInput("get_visit_slots", { propertyId: url.searchParams.get("propertyId"), date: url.searchParams.get("date"), period: url.searchParams.get("period") ?? "any" });
        if (!await stub.property(input.propertyId)) return json({ error: "not found" }, 404);
        return json(await stub.availability(input.date, input.period, url.searchParams.get("includeNext") === "true"));
      }
      const slot = path.match(/^\/slots\/([^/]+)$/);
      if (slot && req.method === "GET") { const result = await stub.slot(decodeURIComponent(slot[1]!)); return result ? json(result) : json({ error: "not found" }, 404); }
      if (path === "/bookings" && req.method === "POST") {
        const result = await stub.book(await req.json());
        return json(result, result.status === "rejected" && result.code === "conflict" ? 409 : result.status === "rejected" && result.code === "invalid_input" ? 400 : result.status === "rejected" && result.code === "dependency_failure" ? 503 : 200);
      }
      const operation = path.match(/^\/operations\/([^/]+)$/);
      if (operation && req.method === "GET") { const result = await stub.operation(decodeURIComponent(operation[1]!)); return result ? json(result) : json({ error: "not found" }, 404); }
      if (path === "/callbacks" && req.method === "POST") {
        const o = record(await req.json()); onlyKeys(o, ["operationId", "contact", "reason", "relatedVisitId"]);
        const input = parseToolInput("request_advisor_callback", { contact: o.contact, reason: o.reason });
        const result = await stub.callback(text(o.operationId, "operationId"), input.contact, input.reason, o.relatedVisitId == null ? null : text(o.relatedVisitId, "relatedVisitId"));
        return json(result, result.status === "rejected" && result.code === "conflict" ? 409 : result.status === "rejected" ? 400 : 200);
      }
      if (path === "/snapshot" && req.method === "GET" && auth.scope === "admin") return json(await stub.snapshot());
      return json({ error: "not found" }, 404);
    } catch (e) {
      if (e instanceof DomainError) return json({ status: "rejected", code: e.code, message: e.message }, e.code === "conflict" ? 409 : e.code === "dependency_failure" ? 503 : 400);
      if (e instanceof SyntaxError || e instanceof URIError) return json({ error: "invalid input" }, 400);
      const message = e instanceof Error ? e.message : "";
      const reason = message.includes("circular reference") ? "storage_codec_repeated_reference" : message.includes("hash mismatch") ? "request_hash_mismatch" : "unexpected_error";
      console.error(JSON.stringify({ service: "demo-crm-api", event: "request_failed", error_type: e instanceof Error ? e.name : typeof e, reason }));
      const diagnostic = { reason, error: message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/\+\d{8,15}/g, "[phone]").slice(0, 600) };
      return json({ status: "error", code: "dependency_failure", message: "Service temporarily unavailable", retryable: true, ...(auth.scope === "admin" && testAgency ? { diagnostic } : {}) }, 503);
    }
}
export default { fetch: (req: Request, env: Env) => observeHttp("demo-crm-api", () => handleRequest(req, env)) };
