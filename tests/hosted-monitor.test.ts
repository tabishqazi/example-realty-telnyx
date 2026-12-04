import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { handleMonitor } from "../monitor-api/src/index";
import { monitorPage } from "../monitor-api/src/page";
import { probe } from "../shared/monitor-probe";
import { CRM_BASE_URL, TOOLS_BASE_URL } from "../shared/platform";
import { toolListResult } from "../shared/json-rpc";

const original = { ...process.env };
beforeEach(() => { process.env.MONITOR_TOKEN = "unit-read-only"; process.env.ADMIN_TOKEN = "unit-upstream-admin"; process.env.CRM_SERVICE_TOKEN = "unit-upstream-service"; });
afterEach(() => { vi.useRealTimers(); for (const key of ["MONITOR_TOKEN", "ADMIN_TOKEN", "CRM_SERVICE_TOKEN"]) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; } });
function request(path = "/api/status", token: string | null = "unit-read-only", method = "GET") {
  return new Request("https://monitor.test" + path, { method, headers: token ? { authorization: "Bearer " + token } : {} });
}
function healthyFetch(calls: { url: string; init?: RequestInit }[]): typeof fetch {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return body?.method === "tools/list" ? Response.json({ result: toolListResult() })
      : body ? Response.json({ error: { code: -32001 } }) : Response.json({ ready: true });
  };
}

describe("hosted read-only monitor", () => {
  it("denies missing, wrong and upstream-admin tokens before any probe; never enables CORS", async () => {
    const fetcher = vi.fn();
    for (const token of [null, "wrong", "unit-upstream-admin"]) {
      const response = await handleMonitor(request("/api/status", token), fetcher);
      expect(response.status).toBe(401); expect(response.headers.get("cache-control")).toBe("no-store"); expect(response.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("fails closed if its token or required upstream secrets are not configured", async () => {
    const fetcher = vi.fn(); delete process.env.MONITOR_TOKEN;
    expect((await handleMonitor(request(), fetcher)).status).toBe(401);
    process.env.MONITOR_TOKEN = "unit-read-only"; delete process.env.CRM_SERVICE_TOKEN;
    expect((await handleMonitor(request(), fetcher)).status).toBe(503); expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects mutations, attacker targets and malformed/duplicate scope before probes", async () => {
    const fetcher = vi.fn();
    expect((await handleMonitor(request("/api/status", "unit-read-only", "POST"), fetcher)).status).toBe(405);
    for (const query of ["?target=https://attacker.test", "?inquiry=bad", "?inquiry=i_a&inquiry=i_b", "?inquiry="]) expect((await handleMonitor(request("/api/status" + query), fetcher)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("runs exactly five allowlisted reads with server-side credentials and scoped pending coverage", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const response = await handleMonitor(request("/api/status?inquiry=i_demo"), healthyFetch(calls));
    expect(response.status).toBe(200); const body = await response.json();
    expect(body).toMatchObject({ state: "healthy", intervalMs: 15000, deadlineMs: 4000, staleAfterMs: 35000, execution: "browser_supervised", coverage: "selected_inquiry", history: "per_browser_session", independentProvider: false });
    expect(calls).toHaveLength(5); expect(body.targets).toHaveLength(5); expect(body.targets.every((t: { ok: boolean }) => t.ok)).toBe(true);
    expect(calls[1].url).toBe(TOOLS_BASE_URL + "/admin/observability?inquiry=i_demo");
    expect(calls[2].url).toBe(CRM_BASE_URL + "/health/ready");
    for (const call of calls.slice(0, 3)) expect((call.init?.headers as Record<string, string>).authorization).toBe(call.url.startsWith(CRM_BASE_URL) ? "Bearer unit-upstream-service" : "Bearer unit-upstream-admin");
    expect(calls[3].init?.headers).not.toHaveProperty("authorization"); expect(calls[4].init?.headers).not.toHaveProperty("authorization");
    expect(JSON.parse(String(calls[4].init?.body))).toMatchObject({ method: "tools/call", params: { name: "get_service_status" } });
    expect(JSON.stringify(body)).not.toMatch(/unit-|Bearer|token|contact/);
  });
  it("returns safe degraded samples without raw upstream data, caller text or credential echoes", async () => {
    const fetcher: typeof fetch = async (_url, init) => init?.body ? Response.json({ error: { code: -32001 } }) : Response.json({ message: "Bearer unit-upstream-admin Private Caller", dependencyErrors: { kv: { code: "upstream_http", upstreamStatus: 503, raw: "private" } } }, { status: 503 });
    const response = await handleMonitor(request(), fetcher); const body = await response.json();
    expect(body.state).toBe("degraded"); expect(body.targets[0]).toMatchObject({ reason: "http_503", details: [{ dependency: "kv", code: "upstream_http", upstreamStatus: 503 }] });
    expect(JSON.stringify(body)).not.toMatch(/unit-|Bearer|Private Caller|raw/);
  });
  it("bounds a stalled fetch and stalled JSON body, and cancels the upstream signal", async () => {
    vi.useFakeTimers();
    for (const stalledBody of [false, true]) {
      let signal: AbortSignal | undefined;
      const fetcher: typeof fetch = async (_url, init) => { signal = init?.signal ?? undefined; return stalledBody ? { json: () => new Promise(() => {}), headers: new Headers(), status: 200 } as unknown as Response : new Promise(() => {}); };
      const work = probe({ id: "crm_actor", kind: "ready", url: CRM_BASE_URL }, fetcher, 25);
      await vi.advanceTimersByTimeAsync(26); expect(await work).toMatchObject({ ok: false, reason: "deadline" }); expect(signal?.aborted).toBe(true);
    }
  });
  it("serves a nonce-protected empty shell without secrets or caller data", async () => {
    const response = await handleMonitor(request("/", null)); const html = await response.text();
    const nonce = html.match(/<script nonce="([^"]+)"/)!;
    expect(response.headers.get("content-security-policy")).toContain("script-src 'nonce-" + nonce[1] + "'");
    expect(response.headers.get("cache-control")).toBe("no-store"); expect(html).not.toMatch(/unit-|localStorage|sessionStorage|innerHTML/);
    expect(html).toContain("not an independent provider or an unattended alerting service");
    expect((await handleMonitor(request("/health/live", null))).status).toBe(200);
  });
});

class Element {
  textContent = ""; className = ""; value = ""; disabled = false; children: Element[] = [];
  events = new Map<string, (event: unknown) => void>();
  appendChild(value: Element) { this.children.push(value); }
  replaceChildren() { this.children = []; }
  addEventListener(name: string, handler: (event: unknown) => void) { this.events.set(name, handler); }
}
async function browser(fetcher: () => Promise<unknown>) {
  const html = await monitorPage().text(), elements = new Map<string, Element>(), intervals: (() => void)[] = [];
  const get = (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!; };
  const program = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)![1];
  runInNewContext(program, { document: { getElementById: get, createElement: () => new Element() }, window: { addEventListener: () => {} }, AbortController, Date, Math, String, Set, Error, encodeURIComponent, setTimeout: () => 1, clearTimeout: () => {}, setInterval: (fn: () => void) => intervals.push(fn), fetch: fetcher });
  const flush = async () => { for (let n = 0; n < 40; n++) await Promise.resolve(); };
  get("token").value = "unit-read-only"; get("login").events.get("submit")!({ preventDefault() {} }); await flush();
  return { get, flush, paint: () => intervals[0]() };
}
function snapshot(ok = false) {
  return { checkedAt: Date.now(), execution: "browser_supervised", coverage: "dependencies_only", targets: Array.from({ length: 5 }, (_, index) => ({ id: "probe_" + index, ok, reason: ok ? "ok" : "http_503", checkedAt: Date.now(), latencyMs: 25 })) };
}
describe("hosted monitor browser behavior through DOM mocks, not visual acceptance", () => {
  it("requires two failed rounds for fault, resets on recovery, and clears data on sign-out", async () => {
    let ok = false; const b = await browser(async () => ({ ok: true, status: 200, json: async () => snapshot(ok) }));
    expect(b.get("state").textContent).toBe("DEGRADED");
    b.get("refresh").events.get("click")!({}); await b.flush(); expect(b.get("state").textContent).toBe("FAULT");
    ok = true; b.get("refresh").events.get("click")!({}); await b.flush(); expect(b.get("state").textContent).toBe("HEALTHY");
    b.get("signout").events.get("click")!({}); expect(b.get("state").textContent).toBe("LOCKED"); expect(b.get("targets").children).toHaveLength(0); expect(b.get("failures").children).toHaveLength(0);
  });
  it("shows stale immediately after refresh failure and when samples age out", async () => {
    let fail = false; const b = await browser(async () => { if (fail) throw Error(); return { ok: true, status: 200, json: async () => snapshot(true) }; });
    expect(b.get("state").textContent).toBe("HEALTHY");
    fail = true; b.get("refresh").events.get("click")!({}); await b.flush(); expect(b.get("state").textContent).toBe("STALE"); expect(b.get("targets").children).toHaveLength(5);
    fail = false; b.get("refresh").events.get("click")!({}); await b.flush();
    const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 40000); b.paint(); expect(b.get("state").textContent).toBe("STALE"); spy.mockRestore();
  });
  it("ignores a late response after sign-out", async () => {
    let resolve: ((value: unknown) => void) | undefined;
    const b = await browser(() => new Promise(value => { resolve = value; }));
    b.get("signout").events.get("click")!({}); resolve!({ ok: true, status: 200, json: async () => snapshot(true) }); await b.flush();
    expect(b.get("state").textContent).toBe("LOCKED"); expect(b.get("targets").children).toHaveLength(0);
  });
});
