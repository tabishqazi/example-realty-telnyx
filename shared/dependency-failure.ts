// Only fixed classifications and numeric HTTP status escape a dependency error.
export interface DependencyFailure {
  code: "deadline" | "upstream_http" | "invalid_json" | "unavailable" | "invalid_config";
  upstreamStatus?: number;
}
export function dependencyFailure(error: unknown): DependencyFailure {
  if (error instanceof SyntaxError) return { code: "invalid_json" };
  if (error instanceof Error) {
    if (error.message === "dependency deadline" || error.name === "TimeoutError" || error.name === "AbortError") return { code: "deadline" };
    const match = error.message.match(/\bHTTP\s+([45]\d{2})\b/);
    if (match) return { code: "upstream_http", upstreamStatus: Number(match[1]) };
  }
  return { code: "unavailable" };
}
