/**
 * Minimal MCP-over-HTTP (Streamable HTTP) JSON-RPC helpers.
 *
 * The MCP server speaks JSON-RPC 2.0. This module centralizes message
 * construction so the handler and unit tests share one definition of a
 * correct response, error, and tool-result shape.
 *
 * Pure module: no platform dependencies.
 */

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}
import { DOMAIN_TOOLS } from "./tool-definitions";

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function isJsonRpcRequest(v: unknown): v is JsonRpcRequest {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return o.jsonrpc === "2.0" && typeof o.method === "string";
}

export function ok(id: unknown, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id as JsonRpcResponse["id"], result };
}

export function err(id: unknown, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id as JsonRpcResponse["id"], error: { code, message, data } };
}

/** MCP server info returned from `initialize`. */
export const SERVER_INFO = { name: "tools-api", version: "0.1.0" };
export const PROTOCOL_VERSION = "2025-06-18";

/** The single Phase 0 MCP tool definition returned from `tools/list`. */
export const SERVICE_STATUS_TOOL = {
  name: "get_service_status",
  description:
    "Verifies that the service line is ready and booking is enabled. Call it once at the start of the conversation, then report the result to the caller in one short sentence. Takes no arguments.",
  inputSchema: {
    type: "object" as const,
    properties: {} as Record<string, unknown>,
    additionalProperties: false,
  },
};

export function toolListResult() {
  return { tools: [SERVICE_STATUS_TOOL, ...DOMAIN_TOOLS] };
}

/** Build an MCP tool result with a single text content part. */
export function toolTextResult(text: string, isError = false) {
  return {
    content: [{ type: "text", text }],
    isError,
  };
}

/** Build an MCP tool error result (structured, isError true). */
export function toolErrorResult(message: string) {
  return toolTextResult(message, true);
}
