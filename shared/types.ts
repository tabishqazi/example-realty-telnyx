/**
 * Cross-service shared types for the Real Estate Voice Assistant.
 *
 * Phase 0 keeps these intentionally small: a call binding, the persisted
 * inquiry status, the per-call MCP credential payload, and audit events.
 * Later phases extend them but must not break the existing field set.
 */

/** Trusted call binding recorded by the context function and stored on the actor. */
export interface CallBinding {
  inquiryId: string;
  assistantId: string | null;
  agentTarget: string | null;
  endUserTarget: string | null;
  callControlId: string | null;
  channel: string | null;
  bookingEnabled: boolean;
  createdAt: number;
}

/** Persisted inquiry status returned to authorized callers. */
export interface InquiryStatus {
  inquiryId: string;
  initialized: boolean;
  binding: CallBinding | null;
  accessCount: number;
  lastToolAt: number | null;
  lastToolName: string | null;
  audit: AuditEvent[];
}

/** Concise application audit event. No secrets, no raw caller PII beyond masked target. */
export interface AuditEvent {
  seq: number;
  at: number;
  source: string;
  purpose: string;
  outcome: "ok" | "rejected" | "error";
  detail: string;
  records?: Array<{ id: string; version: number; fields: string[] }>;
  fieldsRetrieved?: string[];
  fieldsExposed?: string[];
  operationId?: string;
  criteria?: Record<string, unknown>;
}

/** Payload carried inside the signed per-call MCP credential. */
export interface McpCredentialPayload {
  v: 1;
  /** Inquiry actor instance name (call-bound). */
  iid: string;
  /** Agent target (masked in logs). */
  agt: string | null;
  /** Routing flag mirrored onto the credential so the tool can speak it. */
  be: boolean;
  iat: number;
  exp: number;
  /** Mandatory at the deployed service boundary for current credentials. */
  aud?: string;
  aid?: string;
  cid?: string;
}

/** Shape of an MCP tools/call result text content we return to the assistant. */
export interface ServiceStatusResult {
  status: "ok" | "unauthorized" | "error";
  booking_enabled: boolean;
  accesses: number;
  ready: boolean;
}

/** Header lookup that folds keys case-insensitively. */
export function headerGetter(headers: Record<string, string>): (name: string) => string | undefined {
  const lowered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v;
  return (name: string) => lowered[name.toLowerCase()];
}
