/**
 * Call-identity validation for the dynamic-variables initialization webhook.
 *
 * A signed initialization event is necessary but not sufficient for per-call
 * state: the event must also carry the identifiers that make the call unique.
 * Without call_control_id, two different phone callers would resolve to the
 * same actor instance, violating call isolation.
 *
 * This module is pure (only node:crypto) so the binding rules are unit-tested
 * off-platform against the same logic the deployed function uses.
 */
import { createHash } from "node:crypto";

export interface InitPayload {
  telnyx_agent_target?: string | null;
  telnyx_end_user_target?: string | null;
  call_control_id?: string | null;
  assistant_id?: string | null;
  telnyx_conversation_channel?: string | null;
}

export type IdentityResult =
  | { ok: true; inquiryId: string; channel: string; callControlId: string; agentTarget: string | null; endUserTarget: string | null; assistantId: string | null }
  | { ok: false; reason: string; channel: string | null };

/**
 * Validate call identity and derive the per-call inquiry id.
 *
 * Phone calls require call_control_id (unique per call leg). The inquiry id
 * is derived solely from call_control_id so two simultaneous calls produce
 * two distinct actor instances, while a duplicate delivery of the same call
 * (same call_control_id) resolves to the same instance for idempotency.
 *
 * Non-phone channels (sms_chat, web_call) are not given per-call state in
 * Phase 0. The caller is told to fail closed: no state, no credential.
 */
export function validateCallIdentity(payload: InitPayload, expectedAssistantId?: string): IdentityResult {
  const channel = payload.telnyx_conversation_channel ?? null;
  const callControlId = payload.call_control_id ?? null;
  const agentTarget = payload.telnyx_agent_target ?? null;
  const endUserTarget = payload.telnyx_end_user_target ?? null;
  const assistantId = payload.assistant_id ?? null;

  if (channel !== "phone_call") {
    return { ok: false, reason: "unsupported-channel", channel };
  }
  if (typeof callControlId !== "string" || callControlId.trim().length === 0 || callControlId.length > 1024) {
    return { ok: false, reason: "missing-call-control-id", channel };
  }
  if (expectedAssistantId && assistantId !== expectedAssistantId) return { ok: false, reason: "wrong-assistant", channel };
  if ((agentTarget !== null && typeof agentTarget !== "string") || (endUserTarget !== null && typeof endUserTarget !== "string")) return { ok: false, reason: "invalid-target", channel };
  const h = createHash("sha256").update(callControlId).digest("base64url");
  return {
    ok: true,
    inquiryId: "i_" + h.slice(0, 24),
    channel,
    callControlId,
    agentTarget,
    endUserTarget,
    assistantId,
  };
}
