import { describe, expect, it } from "vitest";
import { buildVoiceFlow, VOICE_INSTRUCTIONS, HANGUP_TOOL_ID, CALL_LIMITS, PROPOSAL_READBACK, VERIFICATION_INSTRUCTIONS } from "../shared/voice-workflow";
import { DOMAIN_TOOLS } from "../shared/tool-definitions";
describe("voice configuration", () => {
  it("positions every reachable node and separates the normal path from branches", () => {
    const flow = buildVoiceFlow(), ids = new Set(flow.nodes.map(n => n.id)), reached = new Set([flow.start_node_id]);
    expect(ids.size).toBe(flow.nodes.length);
    expect(new Set(flow.edges.map(e => e.id)).size).toBe(flow.edges.length);
    expect(new Set(flow.nodes.map(n => JSON.stringify(n.position))).size).toBe(flow.nodes.length);
    expect(flow.nodes.every(n => Number.isFinite(n.position.x) && Number.isFinite(n.position.y))).toBe(true);
    const spine = ["n_greeting", "n_verify", "n_discovery", "n_select", "n_assist", "n_readback", "n_confirm", "n_book", "n_done"];
    const positions = spine.map(id => flow.nodes.find(n => n.id === id)!.position);
    expect(new Set(positions.map(p => p.x)).size).toBe(1);
    expect(positions.map(p => p.y)).toEqual(positions.map(p => p.y).sort((a, b) => a - b));
    for (let i = 1; i < spine.length; i++) {
      expect(flow.edges.some(e => e.start_node_id === spine[i - 1] && e.target.node_id === spine[i])).toBe(true);
    }
    for (let i = 0; i < flow.nodes.length; i++) for (const edge of flow.edges) {
      expect(ids.has(edge.start_node_id)).toBe(true); expect(ids.has(edge.target.node_id)).toBe(true);
      if (reached.has(edge.start_node_id)) reached.add(edge.target.node_id);
    }
    expect(reached.size).toBe(flow.nodes.length);
  });
  it("preserves global safety instructions at every prompt node", () => {
    const prompts = buildVoiceFlow().nodes.filter(n => n.type === "prompt");
    expect(prompts.filter(n => n.id !== "n_verify").every(n => "instructions_mode" in n && n.instructions_mode === "append")).toBe(true);
    expect(prompts.find(n => n.id === "n_verify")).toMatchObject({ instructions_mode: "replace", instructions: VERIFICATION_INSTRUCTIONS });
    expect(VERIFICATION_INSTRUCTIONS).toContain("exact readback and explicit caller acceptance");
    expect(VERIFICATION_INSTRUCTIONS).toContain("Only an authoritative confirmed receipt");
    expect(VOICE_INSTRUCTIONS).toContain("Only a confirmed result");
    expect(VOICE_INSTRUCTIONS).toContain("actual short utterance");
    expect(VOICE_INSTRUCTIONS).toContain("Never calculate paise");
    expect(VOICE_INSTRUCTIONS).toContain("never Markdown, numbered lists");
  });
  it("gives Verification a focused prompt and an immediate transition backed by the current service result", () => {
    const { edges } = buildVoiceFlow();
    expect(VERIFICATION_INSTRUCTIONS).toContain("Call it silently as your first action");
    expect(VERIFICATION_INSTRUCTIONS).not.toContain("call prepare_visit");
    expect(edges.find(e => e.id === "e_verified_now")).toMatchObject({ start_node_id: "n_verify", target: { node_id: "n_discovery" }, condition: { type: "llm", prompt: expect.stringContaining("status ok and ready true") } });
    expect(edges.find(e => e.id === "e_verification_missing")?.condition).toMatchObject({ prompt: expect.stringContaining("check not yet called is not failure evidence") });
  });
  it("cannot route to commit or completion on an unguarded default edge", () => {
    const edges = buildVoiceFlow().edges;
    for (const target of ["n_book", "n_done"]) expect(edges.filter(e => e.target.node_id === target).every(e => e.condition.type === "expression")).toBe(true);
    expect(edges.find(e => e.id === "e_accepted")?.condition).toMatchObject({ expression: { left: { name: "confirmation_status" }, right: { value: "accepted" } } });
    expect(edges.find(e => e.id === "e_prepared")?.condition).toMatchObject({ type: "llm", prompt: expect.stringContaining("from this planning turn") });
  });
  it("delivers the current server proposal through a Speak node before recording agreement", () => {
    const { nodes, edges } = buildVoiceFlow();
    expect(PROPOSAL_READBACK).toEqual({ tool_name: "prepare_visit", name: "proposal_readback", value_path: "summary" });
    expect(nodes.find(n => n.id === "n_readback")).toMatchObject({ type: "speak", message: "{{proposal_readback}}. No visit is booked yet. Would you like me to book this exact visit?" });
    expect(edges.filter(e => e.target.node_id === "n_confirm")).toMatchObject([
      { start_node_id: "n_readback", condition: { type: "default" } },
    ]);
    expect(edges.filter(e => e.start_node_id === "n_readback")).toHaveLength(1);
  });
  it("keeps idle, no-match, ambiguous, rejected and stale outcomes out of commit paths", () => {
    const { edges } = buildVoiceFlow();
    // Telnyx evaluates variable comparisons before offering voice transitions.
    function deterministicRoute(node: string, values: Record<string, string>) {
      return edges.find(e => e.start_node_id === node && e.condition.type === "expression"
        && values[e.condition.expression.left.name] === e.condition.expression.right.value)?.target.node_id;
    }
    expect(deterministicRoute("n_verify", { service_verified: "ok" })).toBe("n_discovery");
    expect(deterministicRoute("n_verify", { service_verified: "error" })).toBe("n_unavailable");
    expect(deterministicRoute("n_discovery", { search_outcome: "no_match" })).toBeUndefined();
    expect(deterministicRoute("n_assist", { proposal_state: "prepared", confirmation_status: "accepted", booking_outcome: "rejected" })).toBeUndefined();
    for (const status of ["none", "ambiguous", "rejected", "error"]) {
      expect(deterministicRoute("n_confirm", { confirmation_status: status })).toBeUndefined();
    }
    expect(deterministicRoute("n_confirm", { confirmation_status: "accepted" })).toBe("n_book");
    expect(deterministicRoute("n_book", { booking_outcome: "pending" })).toBe("n_recovery");
    expect(deterministicRoute("n_book", { booking_outcome: "rejected" })).toBeUndefined();
    expect(deterministicRoute("n_recovery", { booking_outcome: "pending" })).toBeUndefined();
    expect(deterministicRoute("n_recovery", { booking_outcome: "error" })).toBeUndefined();
    expect(deterministicRoute("n_recovery", { booking_outcome: "rejected" })).toBe("n_assist");
    expect(deterministicRoute("n_recovery", { booking_outcome: "confirmed" })).toBe("n_done");
    expect(deterministicRoute("n_done", { callback_outcome: "pending" })).toBeUndefined();
    expect(deterministicRoute("n_done", { callback_outcome: "acknowledged" })).toBe("n_callback_done");
  });
  it("declares explicit object schemas for all eight meaningful business tools", () => {
    expect(DOMAIN_TOOLS).toHaveLength(8);
    expect(DOMAIN_TOOLS.every(t => t.inputSchema.additionalProperties === false && t.inputSchema.type === "object")).toBe(true);
  });
  it("routes explicit caller completion from every prompt to goodbye and terminal hangup", () => {
    const flow = buildVoiceFlow();
    for (const node of flow.nodes.filter(n => n.type === "prompt")) {
      const closing = flow.edges.find(e => e.start_node_id === node.id && e.target.node_id === "n_goodbye");
      expect(closing?.condition).toMatchObject({ type: "llm" });
      expect(JSON.stringify(closing)).toContain("yes/no to a booking proposal does not satisfy");
      expect(JSON.stringify(closing)).toContain("no unanswered question");
    }
    expect(flow.edges.filter(e => e.start_node_id === "n_goodbye")).toMatchObject([{ target: { node_id: "n_hangup" }, condition: { type: "default" } }]);
    expect(flow.nodes.find(n => n.id === "n_hangup")).toMatchObject({ type: "tool", shared_tool_id: HANGUP_TOOL_ID });
    expect(flow.edges.some(e => e.start_node_id === "n_hangup")).toBe(false);
    expect(flow.edges.filter(e => e.target.node_id === "n_hangup")).toHaveLength(1);
  });
  it("bounds unattended calls without treating silence as booking consent", () => {
    expect(CALL_LIMITS.user_idle_reply_secs).toBeLessThan(CALL_LIMITS.user_idle_timeout_secs);
    expect(CALL_LIMITS.user_idle_timeout_secs).toBeLessThan(CALL_LIMITS.time_limit_secs);
    expect(VOICE_INSTRUCTIONS).toContain("Silence is not agreement to book");
    expect(VOICE_INSTRUCTIONS).toContain("pending and they want to leave");
  });
});
