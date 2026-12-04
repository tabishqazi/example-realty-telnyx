/**
 * Constant-time bearer token comparison for internal service and admin auth.
 *
 * Used by tools-api (ADMIN_TOKEN) and demo-crm-api (CRM_ADMIN_TOKEN /
 * CRM_SERVICE_TOKEN). A missing configured secret means every request is
 * denied, so a misconfigured function fails closed.
 *
 * Pure module: depends only on node:crypto.Buffer (via Buffer global).
 */

export type AuthResult = { ok: true; scope: "admin" | "service" } | { ok: false; reason: string };

/**
 * Verify a Bearer token against one or more configured secrets. The first
 * matching secret determines the scope. Comparison is constant-time per
 * candidate; a missing or empty header is rejected without touching the key.
 */
export function verifyBearer(
  authHeader: string | null | undefined,
  candidates: Array<{ token: string | undefined; scope: "admin" | "service" }>,
): AuthResult {
  if (!authHeader) return { ok: false, reason: "missing-authorization" };
  if (!authHeader.startsWith("Bearer ")) return { ok: false, reason: "no-bearer-prefix" };
  const got = authHeader.slice(7).trim();
  if (got.length === 0) return { ok: false, reason: "empty-token" };

  for (const c of candidates) {
    if (!c.token || c.token.length === 0) continue;
    if (constantTimeEqual(got, c.token)) return { ok: true, scope: c.scope };
  }
  return { ok: false, reason: "token-mismatch" };
}

/** Constant-time string equality. Returns false on length mismatch without leaking. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    // Still do a comparison over the shorter to keep timing roughly equal,
    // but the length mismatch is authoritative.
    const len = Math.min(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < len; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
