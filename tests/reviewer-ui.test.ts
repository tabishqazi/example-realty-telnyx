import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { reviewerPage } from "../tools-api/src/reviewer-ui";

class Element {
  textContent = ""; value = ""; className = ""; disabled = false;
  children: Element[] = []; listeners: Record<string, () => unknown> = {}; attrs: Record<string, string> = {};
  classList = { add: (_: string) => {}, remove: (_: string) => {}, toggle: (_: string, __?: boolean) => {} };
  get firstChild() { return this.children[0] ?? null; }
  appendChild(child: Element) { this.children.push(child); return child; }
  removeChild(child: Element) { this.children.splice(this.children.indexOf(child), 1); }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  addEventListener(name: string, fn: () => unknown) { this.listeners[name] = fn; }
}
async function flush() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
async function browser() {
  const elements = new Map<string, Element>(), timeouts = new Map<number, () => void>();
  let id = 0, poll: (() => void) | null = null, failure = false, blocked = false, release: (() => void) | null = null;
  let visits = 1, callbacks: Array<Record<string, unknown>> = [], slots: Array<Record<string, unknown>> = [], inquiries: string[] = [], bodyBlocked = false, bodyRelease: (() => void) | null = null;
  let failurePath: string | null = null;
  const get = (name: string) => { if (!elements.has(name)) elements.set(name, new Element()); return elements.get(name)!; };
  const calls: Array<{ path: string; headers: Record<string, string>; signal?: AbortSignal }> = [];
  const doc = { hidden: false, getElementById: get, createElement: () => new Element(), addEventListener: (_: string, __: () => void) => {} };
  const fetcher = async (path: string, init: RequestInit) => {
    calls.push({ path, headers: init.headers as Record<string, string>, signal: init.signal ?? undefined });
    if (blocked && path.endsWith("snapshot")) await new Promise<void>((ok, reject) => { release = ok; init.signal?.addEventListener("abort", () => reject(new Error("timeout"))); });
    const data = path.endsWith("session") ? { authenticated: true }
      : path.endsWith("flags") ? { booking_enabled: true, config_ok: true }
      : path.endsWith("status") ? { canonicalVisits: visits, legacyVisitCount: 4, callbacks: 0 }
      : path.includes("/inquiries/") ? (inquiries.push(path), { inquiry: { inquiryId: path.split("/").at(-1), stage: "pending", accessCount: 1 }, operations: [], audit: [] })
      : { properties: [], slots, callbacks, visits: Array.from({ length: visits }, (_, n) => ({ id: "v_" + n, propertyId: "p1", slotId: "s1", contact: { name: "S.", phone: "****0123" } })) };
    return { status: failure || path === failurePath ? 503 : 200, json: async () => {
      if (bodyBlocked && path.endsWith("snapshot")) await new Promise<void>((ok, reject) => { bodyRelease = ok; init.signal?.addEventListener("abort", () => reject(new Error("body timeout"))); });
      return data;
    } };
  };
  const html = await reviewerPage().text(), script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  runInNewContext(script, { document: doc, window: { confirm: () => false }, fetch: fetcher, AbortController, Intl, Date, Promise, setInterval: (fn: () => void) => { poll = fn; return 1; }, clearInterval: () => { poll = null; }, setTimeout: (fn: () => void) => { const n = ++id; timeouts.set(n, fn); return n; }, clearTimeout: (n: number) => timeouts.delete(n) });
  async function click(name: string) { get(name).listeners.click!(); await flush(); }
  async function login() { get("token-input").value = "fictional-reviewer-token"; await click("sign-in-button"); }
  return { callbacks, slots, get, calls, doc, login, click, tick: async () => { poll?.(); await flush(); }, fail: () => { failure = true; }, failPath: (path: string | null) => { failurePath = path; }, block: () => { blocked = true; }, blockBody: () => { bodyBlocked = true; }, releaseBody: async () => { bodyRelease?.(); await flush(); }, release: async () => { release?.(); await flush(); }, timeout: async () => { for (const fn of [...timeouts.values()]) fn(); await flush(); }, setVisits: (n: number) => { visits = n; } };
}

describe("actual reviewer browser script with a DOM/fetch boundary", () => {
  it("shows future openings without counting an occupied visit or deleting historical records", async () => {
    const b = await browser(), now = Date.now();
    b.slots.push(...[
      { id: "past", at: now - 86400000 },
      { id: "s1", at: now + 86400000 },
      { id: "free", at: now + 2 * 86400000 },
    ].map(slot => ({ id: slot.id, startAt: new Date(slot.at).toISOString(), endAt: new Date(slot.at + 1800000).toISOString(), available: true, advisorId: "advisor_demo_1" })));
    await b.login();
    const rows = b.get("slots-table").children[0]!.children[1]!.children;
    expect(rows).toHaveLength(2); expect(rows.map(row => row.children[4]!.textContent)).toEqual(["s1", "free"]);
    expect(rows[0]!.children[2]!.children[0]!.textContent).toBe("occupied by visit");
    expect(b.get("calendar-availability").textContent).toContain("Upcoming openings: 1");
    expect(b.slots).toHaveLength(3); expect(b.get("visits-list").children).toHaveLength(1);
    await b.click("sign-out"); expect(b.get("calendar-availability").textContent).toBe("");
  });
  it("renders callback receipts newest first, retains them on snapshot failure and clears them on sign-out", async () => {
    const b = await browser();
    b.callbacks.push(
      { id: "cb_old", operationId: "cbop_old", createdAt: "2026-12-03T01:00:00Z", contact: { name: "S.", phone: "****0123" }, reason: "private callback reason" },
      { id: "cb_new", operationId: "cbop_new", createdAt: "2026-12-04T01:00:00Z", relatedVisitId: "visit_1", contact: { name: "N.", phone: "****4321" } },
    );
    await b.login();
    const host = b.get("callbacks-list"), rows = host.children[0]!.children[1]!.children;
    expect(rows.map(row => row.children[0]!.textContent)).toEqual(["cb_new", "cb_old"]);
    expect(rows[0]!.children[1]!.textContent).toBe("Recorded");
    expect(rows[0]!.children[3]!.textContent).toBe("N. / ****4321");
    expect(rows[0]!.children[4]!.textContent).toBe("visit_1");
    expect(rows[1]!.children[4]!.textContent).toBe("General inquiry");
    expect(JSON.stringify(host)).not.toContain("private callback reason");
    b.failPath("/reviewer/api/snapshot"); await b.tick();
    expect(host.children[0]!.children[1]!.children).toBe(rows);
    await b.click("sign-out"); expect(host.children).toHaveLength(0);
  });
  it("clears the sign-in field, authenticates data calls and reloads canonical changes", async () => {
    const b = await browser(); await b.login();
    expect(b.get("token-input").value).toBe("");
    expect(b.get("status-line").textContent).toBe("live");
    expect(b.calls.every(c => c.headers.authorization === "Bearer fictional-reviewer-token")).toBe(true);
    b.setVisits(2); await b.tick();
    expect(b.get("calendar-status").textContent).toBe("Canonical visits: 2");
  });
  it("marks HTTP failure stale and retains the last canonical data", async () => {
    const b = await browser(); await b.login(); const before = b.get("visits-list").children.length;
    b.fail(); await b.tick();
    expect(b.get("status-line").textContent).toBe("stale");
    expect(b.get("visits-list").children.length).toBe(before);
  });
  it("bounds a stalled refresh, prevents overlapping polls and allows retry afterward", async () => {
    const b = await browser(); await b.login(); b.block(); await b.tick(); const count = b.calls.length;
    await b.tick(); expect(b.calls).toHaveLength(count);
    await b.timeout(); expect(b.get("status-line").textContent).toBe("stale");
    await b.tick(); expect(b.calls.length).toBeGreaterThan(count);
  });
  it("keeps the timeout active through a stalled JSON body and releases refresh controls", async () => {
    const b = await browser(); await b.login(); b.blockBody(); await b.tick();
    expect(b.get("refresh").disabled).toBe(true); await b.timeout();
    expect(b.get("status-line").textContent).toBe("stale"); expect(b.get("refresh").disabled).toBe(false);
  });
  it("names a failed booking-config source and recovers on the next successful round", async () => {
    const b = await browser(); await b.login(); b.failPath("/reviewer/api/flags"); await b.tick();
    expect(b.get("refresh-issues").textContent).toContain("Booking configuration: HTTP 503");
    expect(b.get("status-line").textContent).toBe("degraded"); expect(b.get("refresh").disabled).toBe(false);
    b.failPath(null); await b.tick(); expect(b.get("status-line").textContent).toBe("live");
  });
  it("continues canonical calendar refresh while booking settings are unavailable and disables flag controls", async () => {
    const b = await browser(); await b.login(); b.failPath("/reviewer/api/flags"); b.setVisits(2); await b.tick();
    expect(b.get("calendar-status").textContent).toBe("Canonical visits: 2");
    expect(b.get("booking-flag").textContent).toBe("unknown (configuration unavailable)");
    expect(b.get("flag-enable").disabled).toBe(true); expect(b.get("flag-disable").disabled).toBe(true);
    expect(b.get("refresh-issues").textContent).toContain("CRM records refreshed");
    b.failPath(null); await b.tick(); expect(b.get("booking-flag").textContent).toBe("true"); expect(b.get("flag-disable").disabled).toBe(false);
  });
  it("authenticates without KV availability and shows a degraded workspace with current CRM records", async () => {
    const b = await browser(); b.failPath("/reviewer/api/flags"); await b.login();
    expect(b.calls[0].path).toBe("/reviewer/api/session"); expect(b.get("calendar-status").textContent).toBe("Canonical visits: 1");
    expect(b.get("status-line").textContent).toBe("degraded");
  });
  it("retains stale calendar records if the CRM snapshot fails even when other sources succeed", async () => {
    const b = await browser(); await b.login(); b.failPath("/reviewer/api/snapshot"); b.setVisits(2); await b.tick();
    expect(b.get("calendar-status").textContent).toBe("Canonical visits: 1");
    expect(b.get("status-line").textContent).toBe("stale"); expect(b.get("properties-status").textContent).toContain("current CRM state is unverified");
  });
  it("discards an old-session response whose body finishes after sign-out", async () => {
    const b = await browser(); await b.login(); b.blockBody(); await b.tick();
    await b.click("sign-out"); await b.releaseBody();
    expect(b.get("visits-list").children).toHaveLength(0); expect(b.get("sign-in-message").textContent).toBe("Signed out.");
  });
  it("clears data on sign out and discards an in-flight old-session response", async () => {
    const b = await browser(); await b.login(); b.block(); await b.tick();
    await b.click("sign-out"); await b.release();
    expect(b.get("visits-list").children).toHaveLength(0);
    expect(b.get("inquiry-detail").children).toHaveLength(0);
    expect(b.get("sign-in-message").textContent).toBe("Signed out.");
  });
  it("pauses refreshing when the page is hidden", async () => {
    const b = await browser(); await b.login(); b.doc.hidden = true; const count = b.calls.length;
    await b.tick(); expect(b.calls).toHaveLength(count);
  });
});
