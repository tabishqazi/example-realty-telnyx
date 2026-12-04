import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
const modulePath = "../scripts/monitor.mjs";
const { dashboard, probe } = await import(modulePath);
class Element {
  textContent = ""; className = ""; children: Element[] = [];
  appendChild(child: Element) { this.children.push(child); return child; }
  replaceChildren() { this.children = []; }
}
async function render(checkedAt: number) {
  const elements = new Map<string, Element>();
  const get = (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!; };
  const target = { id: "tools_dependencies", reason: "http_503", latencyMs: 500, failures: 2, checkedAt, details: [{ dependency: "kv", code: "upstream_http", upstreamStatus: 429 }], requestId: "12345678-1234-1234-1234-123456789abc" };
  const snapshot = { state: "fault", stale: false, checkedAt, staleAfterMs: 35000, targets: [target], recentFailures: [target] };
  const script = dashboard().match(/<script>([\s\S]*?)<\/script>/)![1];
  runInNewContext(script, { document: { getElementById: get, createElement: () => new Element() }, Date, String, Error, AbortSignal, setInterval: () => 1, fetch: async () => ({ ok: true, json: async () => snapshot }) });
  for (let n = 0; n < 30; n++) await Promise.resolve();
  return { get };
}
describe("monitor implementation through mocked HTTP and DOM boundaries, not visual QA", () => {
  it("retains sanitized dependency codes and request correlation without raw error bodies", async () => {
    const sample = await probe({ id: "tools_dependencies", url: "https://example.invalid", kind: "ready" }, async () => Response.json({ ready: false, dependencyErrors: { kv: { code: "upstream_http", upstreamStatus: 503, raw: "Bearer private-token" } }, message: "private-token" }, { status: 503, headers: { "x-request-id": "12345678-1234-1234-1234-123456789abc" } }));
    expect(sample).toMatchObject({ ok: false, reason: "http_503", requestId: "12345678-1234-1234-1234-123456789abc", details: [{ dependency: "kv", code: "upstream_http", upstreamStatus: 503 }] });
    expect(JSON.stringify(sample)).not.toContain("private-token");
  });
  it("renders the actual failing dependency and recent failure request ID as text", async () => {
    const b = await render(Date.now());
    expect(b.get("state").textContent).toBe("FAULT");
    expect(b.get("targets").children[0].children[1].textContent).toContain("kv: upstream_http 429");
    expect(b.get("failures").children[0].textContent).toContain("request 12345678-1234-1234-1234-123456789abc");
  });
  it("labels an old fault snapshot stale using the current clock", async () => {
    const b = await render(Date.now() - 40000); expect(b.get("state").textContent).toBe("STALE");
  });
});
