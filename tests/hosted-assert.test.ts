import { describe, it, expect } from "vitest";
import {
  newAssertState,
  assertTrue,
  assertEqual,
  assertStatus,
  assertJsonRpcResult,
  assertJsonRpcError,
  summarize,
  toolResultJson,
  type ProbeResult,
} from "../shared/hosted-assert";

function makeProbe(status: number, text: string): ProbeResult {
  let json: unknown | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status, text, json, ok: status >= 200 && status < 300 };
}

describe("hosted-check assertion framework", () => {
  it("counts a passing assertTrue", () => {
    const st = newAssertState();
    assertTrue(st, "t", 1 === 1, "should pass");
    expect(st.passed).toBe(1);
    expect(st.failed).toBe(0);
  });

  it("counts a failing assertTrue and records the failure", () => {
    const st = newAssertState();
    const value: number = 1;
    const other: number = 2;
    assertTrue(st, "t", value === other, "should fail");
    expect(st.failed).toBe(1);
    expect(st.failures).toHaveLength(1);
    expect(st.failures[0]).toContain("should fail");
  });

  it("assertEqual passes on equality and fails on inequality", () => {
    const st = newAssertState();
    assertEqual(st, "t", 200, 200, "status");
    assertEqual(st, "t", 200, 500, "status");
    expect(st.passed).toBe(1);
    expect(st.failed).toBe(1);
    expect(st.failures[0]).toContain("200");
    expect(st.failures[0]).toContain("500");
  });

  it("assertStatus passes on match and fails on mismatch", () => {
    const st = newAssertState();
    assertStatus(st, "t", makeProbe(200, ""), 200);
    assertStatus(st, "t", makeProbe(500, ""), 200);
    expect(st.passed).toBe(1);
    expect(st.failed).toBe(1);
  });

  it("assertJsonRpcResult passes on a result and fails on an error", () => {
    const ok = newAssertState();
    assertJsonRpcResult(ok, "t", makeProbe(200, '{"jsonrpc":"2.0","id":1,"result":{}}'));
    expect(ok.failed).toBe(0);

    const bad = newAssertState();
    assertJsonRpcResult(bad, "t", makeProbe(200, '{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"x"}}'));
    expect(bad.failed).toBeGreaterThan(0);
  });

  it("assertJsonRpcError passes on an error and fails on a result", () => {
    const ok = newAssertState();
    assertJsonRpcError(ok, "t", makeProbe(200, '{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"x"}}'), -32001);
    expect(ok.failed).toBe(0);

    const bad = newAssertState();
    assertJsonRpcError(bad, "t", makeProbe(200, '{"jsonrpc":"2.0","id":2,"result":{}}'));
    expect(bad.failed).toBeGreaterThan(0);
  });

  it("summarize returns exit code 0 when no failures and 1 when failures exist", () => {
    const ok = newAssertState();
    assertTrue(ok, "t", true, "");
    expect(summarize(ok).exitCode).toBe(0);

    const bad = newAssertState();
    assertTrue(bad, "t", false, "fail");
    expect(summarize(bad).exitCode).toBe(1);
  });

  it("summarize returns exit code 1 even if the response is HTTP 500 (the original bug)", () => {
    const st = newAssertState();
    assertStatus(st, "mcp", makeProbe(500, "Internal Server Error"), 200);
    const s = summarize(st);
    expect(s.exitCode).toBe(1);
    expect(s.message).toContain("FAIL");
  });

  it("summarize returns exit code 1 on a non-JSON body where JSON was expected", () => {
    const st = newAssertState();
    assertJsonRpcResult(st, "mcp", makeProbe(200, "Internal Server Error"));
    expect(summarize(st).exitCode).toBe(1);
  });

  it("toolResultJson extracts and parses the tool result text", () => {
    const p = makeProbe(200, '{"jsonrpc":"2.0","id":6,"result":{"content":[{"type":"text","text":"{\\"status\\":\\"ok\\",\\"accesses\\":1}"}],"isError":false}}');
    const j = toolResultJson(p);
    expect(j).not.toBeNull();
    expect(j?.status).toBe("ok");
    expect(j?.accesses).toBe(1);
  });

  it("toolResultJson returns null on a non-result response", () => {
    const p = makeProbe(200, '{"jsonrpc":"2.0","id":6,"error":{"code":-32001,"message":"unauthorized"}}');
    expect(toolResultJson(p)).toBeNull();
  });
});
