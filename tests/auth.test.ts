import { describe, it, expect } from "vitest";
import { verifyBearer, constantTimeEqual } from "../shared/auth";

describe("verifyBearer", () => {
  it("accepts a valid admin token", () => {
    const r = verifyBearer("Bearer secret-admin", [{ token: "secret-admin", scope: "admin" }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.scope).toBe("admin");
  });

  it("accepts a valid service token", () => {
    const r = verifyBearer("Bearer svc-tok", [
      { token: "admin-tok", scope: "admin" },
      { token: "svc-tok", scope: "service" },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.scope).toBe("service");
  });

  it("rejects a missing header", () => {
    expect(verifyBearer(null, [{ token: "x", scope: "admin" }]).ok).toBe(false);
    expect(verifyBearer("", [{ token: "x", scope: "admin" }]).ok).toBe(false);
  });

  it("rejects a non-Bearer header", () => {
    const r = verifyBearer("Basic abc", [{ token: "abc", scope: "admin" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("no-bearer-prefix");
  });

  it("rejects an empty token", () => {
    const r = verifyBearer("Bearer ", [{ token: "x", scope: "admin" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("empty-token");
  });

  it("rejects a wrong token", () => {
    const r = verifyBearer("Bearer wrong", [{ token: "right", scope: "admin" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("token-mismatch");
  });

  it("fails closed when no secret is configured", () => {
    const r = verifyBearer("Bearer x", [{ token: undefined, scope: "admin" }]);
    expect(r.ok).toBe(false);
  });
});

describe("constantTimeEqual", () => {
  it("matches identical strings", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
  });
  it("rejects different strings of same length", () => {
    expect(constantTimeEqual("abc", "abd")).toBe(false);
  });
  it("rejects different lengths", () => {
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("abcd", "abc")).toBe(false);
  });
  it("rejects empty vs nonempty", () => {
    expect(constantTimeEqual("", "a")).toBe(false);
    expect(constantTimeEqual("a", "")).toBe(false);
  });
});
