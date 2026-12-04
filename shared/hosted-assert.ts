/**
 * Assertion helpers for the hosted Phase 0 verification script.
 *
 * Extracted as a pure module so the assertion logic itself is unit-tested
 * against fake responses, proving that failures produce a nonzero exit rather
 * than printing PASS on HTTP 500 or malformed bodies.
 *
 * `assertions` accumulates pass/fail counts; `summarize` reports the result.
 */
export interface AssertState {
  passed: number;
  failed: number;
  failures: string[];
}

export function newAssertState(): AssertState {
  return { passed: 0, failed: 0, failures: [] };
}

export function assertTrue(
  st: AssertState,
  label: string,
  cond: boolean,
  msg: string,
): void {
  if (cond) {
    st.passed++;
  } else {
    st.failed++;
    st.failures.push(`[${label}] ${msg}`);
  }
}

export function assertEqual<T>(
  st: AssertState,
  label: string,
  actual: T,
  expected: T,
  desc: string,
): void {
  const ok = actual === expected;
  if (ok) {
    st.passed++;
  } else {
    st.failed++;
    st.failures.push(`[${label}] ${desc}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Result of an HTTP probe with parsed body (if JSON). */
export interface ProbeResult {
  status: number;
  text: string;
  json: unknown | null;
  ok: boolean;
}

/** Parse a fetch Response into a ProbeResult. */
export async function parseResponse(res: Response): Promise<ProbeResult> {
  const text = await res.text();
  let parsed: unknown | null = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, text, json: parsed, ok: res.ok };
}

/** Assert a probe returned the expected HTTP status. */
export function assertStatus(st: AssertState, label: string, p: ProbeResult, expected: number): void {
  assertEqual(st, label, p.status, expected, `HTTP status`);
}

/** Assert a probe body is a JSON-RPC response with a result (not an error). */
export function assertJsonRpcResult(st: AssertState, label: string, p: ProbeResult): void {
  if (!p.json || typeof p.json !== "object") {
    assertTrue(st, label, false, "response is not JSON");
    return;
  }
  const o = p.json as Record<string, unknown>;
  assertTrue(st, label, o.jsonrpc === "2.0", "jsonrpc field missing or wrong");
  assertTrue(st, label, o.error === undefined, `unexpected JSON-RPC error: ${JSON.stringify(o.error)}`);
  assertTrue(st, label, o.result !== undefined, "result field missing");
}

/** Assert a probe body is a JSON-RPC response with an error. */
export function assertJsonRpcError(st: AssertState, label: string, p: ProbeResult, expectedCode?: number): void {
  if (!p.json || typeof p.json !== "object") {
    assertTrue(st, label, false, "response is not JSON");
    return;
  }
  const o = p.json as Record<string, unknown>;
  assertTrue(st, label, o.jsonrpc === "2.0", "jsonrpc field missing or wrong");
  assertTrue(st, label, o.error !== undefined, "expected JSON-RPC error but got result");
  if (expectedCode !== undefined && o.error) {
    const e = o.error as Record<string, unknown>;
    assertEqual(st, label, e.code, expectedCode, "JSON-RPC error code");
  }
}

/** Extract the tool result text from a MCP tools/call response. */
export function toolResultText(p: ProbeResult): string | null {
  if (!p.json || typeof p.json !== "object") return null;
  const o = p.json as Record<string, unknown>;
  const result = o.result;
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  const content = r.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0] as Record<string, unknown>;
  return typeof first.text === "string" ? first.text : null;
}

/** Parse the tool result text as JSON. */
export function toolResultJson(p: ProbeResult): Record<string, unknown> | null {
  const text = toolResultText(p);
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface Summary {
  passed: number;
  failed: number;
  exitCode: number;
  message: string;
}

/** Summarize assertions and decide the exit code. Zero failures => exit 0. */
export function summarize(st: AssertState): Summary {
  const total = st.passed + st.failed;
  if (st.failed === 0) {
    return {
      passed: st.passed,
      failed: 0,
      exitCode: 0,
      message: `PASS: ${st.passed}/${total} assertions passed`,
    };
  }
  return {
    passed: st.passed,
    failed: st.failed,
    exitCode: 1,
    message: `FAIL: ${st.failed}/${total} assertions failed`,
  };
}
