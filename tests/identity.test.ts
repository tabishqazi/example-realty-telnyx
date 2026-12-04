import { describe, it, expect } from "vitest";
import { validateCallIdentity } from "../shared/identity";

describe("validateCallIdentity", () => {
  it("derives a per-call inquiry id from call_control_id", () => {
    const r = validateCallIdentity({
      telnyx_conversation_channel: "phone_call",
      call_control_id: "v3:abc123",
      telnyx_agent_target: "+15551234567",
      telnyx_end_user_target: "+15550000000",
      assistant_id: "assistant-x",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.inquiryId).toMatch(/^i_/);
      expect(r.callControlId).toBe("v3:abc123");
    }
  });

  it("rejects a phone call without call_control_id", () => {
    const r = validateCallIdentity({
      telnyx_conversation_channel: "phone_call",
      call_control_id: null,
      assistant_id: "assistant-x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing-call-control-id");
  });

  it("rejects an empty call_control_id", () => {
    const r = validateCallIdentity({
      telnyx_conversation_channel: "phone_call",
      call_control_id: "   ",
      assistant_id: "assistant-x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("missing-call-control-id");
  });

  it("rejects non-phone channels (sms_chat)", () => {
    const r = validateCallIdentity({
      telnyx_conversation_channel: "sms_chat",
      call_control_id: null,
      assistant_id: "assistant-x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unsupported-channel");
  });

  it("rejects non-phone channels (web_call)", () => {
    const r = validateCallIdentity({
      telnyx_conversation_channel: "web_call",
      call_control_id: null,
      assistant_id: "assistant-x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unsupported-channel");
  });

  it("produces distinct inquiry ids for distinct call_control_ids", () => {
    const a = validateCallIdentity({ telnyx_conversation_channel: "phone_call", call_control_id: "v3:callA", assistant_id: "assistant-x" });
    const b = validateCallIdentity({ telnyx_conversation_channel: "phone_call", call_control_id: "v3:callB", assistant_id: "assistant-x" });
    if (a.ok && b.ok) {
      expect(a.inquiryId).not.toBe(b.inquiryId);
    } else {
      throw new Error("both should be ok");
    }
  });

  it("produces the same inquiry id for a duplicate delivery of the same call", () => {
    const a = validateCallIdentity({ telnyx_conversation_channel: "phone_call", call_control_id: "v3:sameCall", assistant_id: "assistant-x" });
    const b = validateCallIdentity({ telnyx_conversation_channel: "phone_call", call_control_id: "v3:sameCall", assistant_id: "assistant-x" });
    if (a.ok && b.ok) {
      expect(a.inquiryId).toBe(b.inquiryId);
    } else {
      throw new Error("both should be ok");
    }
  });

  it("does not conflate two callers just because they share an assistant id (no call_control_id)", () => {
    // Neither gets state (both rejected), so they cannot share an actor instance.
    const a = validateCallIdentity({ telnyx_conversation_channel: "phone_call", call_control_id: null, assistant_id: "assistant-x", telnyx_agent_target: "+15551111" });
    const b = validateCallIdentity({ telnyx_conversation_channel: "phone_call", call_control_id: null, assistant_id: "assistant-x", telnyx_agent_target: "+15552222" });
    expect(a.ok).toBe(false);
    expect(b.ok).toBe(false);
  });
});
