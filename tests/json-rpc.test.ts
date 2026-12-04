import { describe, it, expect } from "vitest";
import {
  isJsonRpcRequest,
  ok,
  err,
  toolListResult,
  toolTextResult,
  SERVICE_STATUS_TOOL,
} from "../shared/json-rpc";

describe("MCP JSON-RPC helpers", () => {
  it("recognizes a well-formed request", () => {
    expect(isJsonRpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe(true);
    expect(isJsonRpcRequest({ jsonrpc: "1.0", method: "x" })).toBe(false);
    expect(isJsonRpcRequest({ jsonrpc: "2.0" })).toBe(false);
  });

  it("builds ok and error responses with matching id", () => {
    expect(ok(7, { a: 1 })).toEqual({ jsonrpc: "2.0", id: 7, result: { a: 1 } });
    expect(err(7, -32601, "no method")).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32601, message: "no method" },
    });
  });

  it("preserves the verification tool and exposes the eight distinct domain tools", () => {
    const r = toolListResult();
    expect(r.tools).toHaveLength(9);
    expect(new Set(r.tools.map(t => t.name)).size).toBe(9);
    expect(r.tools.map(t => t.name)).toContain("create_site_visit");
    expect(r.tools.map(t => t.name)).toContain("search_properties");
    expect(r.tools[0]).toBe(SERVICE_STATUS_TOOL);
    expect(r.tools[0].name).toBe("get_service_status");
  });

  it("builds a text tool result and an error tool result", () => {
    expect(toolTextResult("hi")).toEqual({ content: [{ type: "text", text: "hi" }], isError: false });
    expect(toolTextResult("nope", true).isError).toBe(true);
  });
});
