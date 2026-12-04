import { DEADLINE_MS, classify, probeDetails, validateResult, type ProbeDetail, type Sample } from "./monitor-core";

export interface ProbeTarget {
  id: string;
  url: string;
  kind: "ready" | "tools" | "auth_denial";
  token?: string;
  body?: unknown;
}
export interface ProbeSample extends Sample { details?: ProbeDetail[]; requestId?: string }

// Targets and privileged credentials are constructed on the server, never from caller URLs.
export async function probe(target: ProbeTarget, fetcher: typeof fetch = fetch, deadlineMs = DEADLINE_MS): Promise<ProbeSample> {
  const start = performance.now(), controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason: string | null = "network_unavailable", details: ProbeDetail[] = [], requestId: string | undefined;
  try {
    const result = await Promise.race([
      (async () => {
        const response = await fetcher(target.url, {
          method: target.body ? "POST" : "GET", redirect: "error", signal: controller.signal,
          headers: { ...(target.token ? { authorization: "Bearer " + target.token } : {}), ...(target.body ? { "content-type": "application/json" } : {}) },
          body: target.body ? JSON.stringify(target.body) : undefined,
        });
        const data: unknown = await response.json().catch(() => null);
        const correlation = response.headers.get("x-request-id");
        return {
          reason: validateResult(target.kind, response.status, data), details: probeDetails(data),
          requestId: /^[a-f0-9-]{36}$/.test(correlation ?? "") ? correlation! : undefined,
        };
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new DOMException("Probe deadline", "TimeoutError")); }, deadlineMs);
      }),
    ]);
    ({ reason, details, requestId } = result);
  } catch (error) { reason = classify(error); }
  finally { if (timer) clearTimeout(timer); }
  return { id: target.id, ok: reason === null, reason: reason ?? "ok", checkedAt: Date.now(), latencyMs: Math.round(performance.now() - start), ...(details.length ? { details } : {}), ...(requestId ? { requestId } : {}) };
}
