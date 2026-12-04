import { describe, it, expect } from "vitest";
import { prepareAuditBatch, AuditExportError } from "../shared/audit-export";
import type { AuditEvent } from "../shared/types";

function baseEvent(seq: number, at: number): AuditEvent {
  return {
    seq,
    at,
    source: "src",
    purpose: "initialize",
    outcome: "ok",
    detail: "d",
  };
}

function buildEvent(
  seq: number,
  at: number,
  extra: Partial<AuditEvent> = {},
): AuditEvent {
  return { ...baseEvent(seq, at), ...extra };
}

describe("prepareAuditBatch", () => {
  describe("determinism", () => {
    it("produces identical bytes/key/digest for logical-equivalent reordered object properties", () => {
      const a = [
        baseEvent(1, 1000),
        buildEvent(2, 2000, {
          records: [
            { id: "p_abc", version: 1, fields: [] },
            { id: "s_xyz", version: 2, fields: [] },
          ],
        }),
      ];
      const b: AuditEvent[] = [
        baseEvent(1, 1000),
        // Different key order on the record object; same safe content.
        {
          ...buildEvent(2, 2000),
          records: [
            { fields: ["x", "y"], version: 1, id: "p_abc" },
            { version: 2, id: "s_xyz", fields: [] },
          ],
        },
      ];
      const ra = prepareAuditBatch("i_stable", a, 0, 100);
      const rb = prepareAuditBatch("i_stable", b, 0, 100);
      expect(ra.kind).toBe("batch");
      expect(rb.kind).toBe("batch");
      const x = ra as Extract<typeof ra, { kind: "batch" }>;
      const y = rb as Extract<typeof ra, { kind: "batch" }>;
      expect(y.content).toBe(x.content);
      expect(y.sha256).toBe(x.sha256);
      expect(y.objectKey).toBe(x.objectKey);
      expect(y.fromSeq).toBe(1);
      expect(y.toSeq).toBe(2);
    });

    it("does not mutate input array or events", () => {
      const a = [
        baseEvent(1, 1000),
        buildEvent(2, 2000, {
          records: [{ id: "p_abc", version: 1, fields: ["x"] }],
        }),
      ];
      const snapshot = JSON.stringify(a);
      prepareAuditBatch("i_nomut", a, 0, 100);
      expect(JSON.stringify(a)).toBe(snapshot);
    });
  });

  describe("pagination/cursor", () => {
    it("returns a bounded batch and unchanged nextCursor at terminal empty", () => {
      const events = [
        baseEvent(1, 1000),
        baseEvent(2, 2000),
        baseEvent(3, 3000),
      ];
      const r1 = prepareAuditBatch("i_page", events, 0, 2);
      const b1 = r1 as Extract<typeof r1, { kind: "batch" }>;
      expect(b1.fromSeq).toBe(1);
      expect(b1.toSeq).toBe(2);
      expect(b1.nextCursor).toBe(2);
      expect(b1.hasMore).toBe(true);
      expect(b1.highWaterSeq).toBe(3);

      const r2 = prepareAuditBatch("i_page", events, b1.nextCursor, 2);
      const b2 = r2 as Extract<typeof r2, { kind: "batch" }>;
      expect(b2.fromSeq).toBe(3);
      expect(b2.toSeq).toBe(3);
      expect(b2.nextCursor).toBe(3);
      expect(b2.hasMore).toBe(false);

      const r3 = prepareAuditBatch("i_page", events, b2.nextCursor, 2);
      expect(r3.kind).toBe("empty");
      expect((r3 as Extract<typeof r3, { kind: "empty" }>).nextCursor).toBe(3);
    });
  });

  describe("gaps", () => {
    it("beginning gap never advances cursor or produces content", () => {
      const events = [baseEvent(3, 3000), baseEvent(4, 4000)];
      const r = prepareAuditBatch("i_g0", events, 0, 100);
      expect(r.kind).toBe("gap");
      const g = r as Extract<typeof r, { kind: "gap" }>;
      expect(g.expectedSeq).toBe(1);
      expect(g.actualSeq).toBe(3);
      expect(g.nextCursor).toBe(0);
    });

    it("middle gap never advances cursor or produces content", () => {
      const events = [
        baseEvent(1, 1000),
        baseEvent(2, 2000),
        baseEvent(5, 5000),
        baseEvent(6, 6000),
      ];
      const r = prepareAuditBatch("i_g1", events, 0, 100);
      expect(r.kind).toBe("gap");
      const g = r as Extract<typeof r, { kind: "gap" }>;
      expect(g.expectedSeq).toBe(3);
      expect(g.actualSeq).toBe(5);
      expect(g.nextCursor).toBe(0);
    });

    it("gap is still reported when it appears at the batch limit boundary", () => {
      const events = [
        baseEvent(1, 1000),
        baseEvent(2, 2000),
        baseEvent(4, 4000),
      ];
      const r = prepareAuditBatch("i_gbound", events, 0, 2);
      expect(r.kind).toBe("batch");
      const b = r as Extract<typeof r, { kind: "batch" }>;
      expect(b.fromSeq).toBe(1);
      expect(b.toSeq).toBe(2);

      const r2 = prepareAuditBatch("i_gbound", events, b.nextCursor, 2);
      expect(r2.kind).toBe("gap");
      const g = r2 as Extract<typeof r2, { kind: "gap" }>;
      expect(g.expectedSeq).toBe(3);
      expect(g.actualSeq).toBe(4);
      expect(g.nextCursor).toBe(2);
    });
  });

  describe("validation faults", () => {
    it("rejects invalid inquiry IDs", () => {
      expect(() => prepareAuditBatch("bad", [], 0, 1)).toThrow(AuditExportError);
    });
    it("rejects duplicate sequence numbers", () => {
      const events = [baseEvent(1, 1000), baseEvent(1, 2000)];
      expect(() => prepareAuditBatch("i_dup", events, 0, 100)).toThrow(
        AuditExportError,
      );
    });
    it("rejects unordered sequence numbers", () => {
      const events = [baseEvent(2, 2000), baseEvent(1, 1000)];
      expect(() => prepareAuditBatch("i_unseq", events, 0, 100)).toThrow(
        AuditExportError,
      );
    });
    it("rejects non-positive sequence numbers", () => {
      const events = [baseEvent(0, 1000)];
      expect(() => prepareAuditBatch("i_neg", events, 0, 100)).toThrow(
        AuditExportError,
      );
    });
    it("rejects negative timestamps", () => {
      const events = [baseEvent(1, -1)];
      expect(() => prepareAuditBatch("i_ts", events, 0, 100)).toThrow(
        AuditExportError,
      );
    });
    it("rejects negative and out-of-high-water cursor", () => {
      const events = [baseEvent(1, 1000)];
      expect(() => prepareAuditBatch("i_c", events, -1, 1)).toThrow(
        AuditExportError,
      );
      expect(() => prepareAuditBatch("i_c", events, 5, 1)).toThrow(
        AuditExportError,
      );
    });
    it("rejects noninteger/out-of-range limit", () => {
      const events = [baseEvent(1, 1000)];
      expect(() => prepareAuditBatch("i_l", events, 0, 0)).toThrow(
        AuditExportError,
      );
      expect(() => prepareAuditBatch("i_l", events, 0, 101)).toThrow(
        AuditExportError,
      );
      expect(() => prepareAuditBatch("i_l", events, 0, 1.5)).toThrow(
        AuditExportError,
      );
    });
    it("rejects audit over 500 entries", () => {
      const events: AuditEvent[] = [];
      for (let i = 1; i <= 501; i++) events.push(baseEvent(i, i * 1000));
      expect(() => prepareAuditBatch("i_big", events, 0, 100)).toThrow(
        AuditExportError,
      );
    });
  });

  describe("privacy projection", () => {
    it("excludes unknown fields and private values even when nested under criteria/records", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          detail: "raw secret",
          criteria: { foo: "bar", nested: { deep: "leak" } },
          fieldsRetrieved: ["ssn"],
          fieldsExposed: ["phone"],
          records: [
            {
              id: "p_safe",
              version: 1,
              fields: ["sensitive-field"],
            } as unknown,
          ] as unknown as AuditEvent["records"],
        },
        {
          ...baseEvent(2, 2000),
          source: "hidden-source",
          operationId: "op_1234567890abcdef",
        },
      ];
      const r = prepareAuditBatch("i_priv", events, 0, 100);
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      const ev0 = parsed.events[0];
      // ev0 has no operationId; outcome must be present instead.
      expect(Object.keys(ev0).sort()).toEqual([
        "at",
        "outcome",
        "purpose",
        "records",
        "seq",
      ]);
      expect(ev0.records[0]).toEqual({ id: "p_safe", version: 1 });
      expect(ev0.records[0].fields).toBeUndefined();
      const ev1 = parsed.events[1];
      expect(ev1.operationId).toBe("op_1234567890abcdef");
      expect(ev1.detail).toBeUndefined();
      expect(ev1.source).toBeUndefined();
      expect(ev1.criteria).toBeUndefined();
      expect(ev1.fieldsRetrieved).toBeUndefined();
      expect(ev1.fieldsExposed).toBeUndefined();
      expect(parsed.schema).toBe(1);
      expect(parsed.inquiryId).toBe("i_priv");
      expect(parsed.fromSeq).toBe(1);
      expect(parsed.toSeq).toBe(2);
      // Forbidden markers never reach serialized content.
      for (const forbidden of [
        "raw secret",
        "sensitive-field",
        "ssn",
        "phone",
        "hidden-source",
        "deep",
        "bar",
        "foo",
      ]) {
        expect(b.content).not.toContain(forbidden);
      }
    });

    it("free-form purpose/outcome must not leak", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          purpose: "EVIL-FREE-FORM-PURPOSE",
          outcome: "weird" as unknown as AuditEvent["outcome"],
        },
      ];
      const r = prepareAuditBatch("i_free", events, 0, 100);
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      expect(parsed.events[0].purpose).toBe("other");
      expect(parsed.events[0].outcome).toBe("unknown");
      expect(b.content).not.toContain("EVIL");
      expect(b.content).not.toContain("weird");
    });

    it("malformed operationId is omitted rather than leaked", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          operationId: "not-a-real-op-id",
        },
      ];
      const r = prepareAuditBatch("i_opid", events, 0, 100);
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      expect(parsed.events[0].operationId).toBeUndefined();
      expect(b.content).not.toContain("not-a-real-op");
    });

    it("valid safe IDs+versions survive while unsafe record text is omitted", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          records: [
            { id: "p_safe", version: 1, fields: [] },
            { id: "unknown_prefix", version: 1, fields: [] },
            { id: "s_good", version: 0, fields: [] },
            { id: "visit_slot", version: 3, fields: ["drop"] },
            { id: "cb_longbutvalid-id_here", version: 2, fields: [] },
            { id: "p_has space", version: 1, fields: [] },
          ] as unknown as AuditEvent["records"],
        },
      ];
      const r = prepareAuditBatch("i_rec", events, 0, 100);
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      const recs = parsed.events[0].records;
      expect(recs).toEqual([
        { id: "p_safe", version: 1 },
        { id: "visit_slot", version: 3 },
        { id: "cb_longbutvalid-id_here", version: 2 },
      ]);
      expect(b.content).not.toContain("unknown");
      expect(b.content).not.toContain("space");
    });

    it("objectKey includes inquiryId, range and full sha256", () => {
      const events = [baseEvent(1, 1000), baseEvent(2, 2000)];
      const r = prepareAuditBatch("i_key", events, 0, 100);
      const b = r as Extract<typeof r, { kind: "batch" }>;
      expect(b.objectKey).toBe(`audit/i_key/1-2-${b.sha256}.json`);
      expect(b.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it("content bytes change when safe event content changes", () => {
      const a = [baseEvent(1, 1000), baseEvent(2, 2000)];
      const b = [baseEvent(1, 1000), baseEvent(2, 5000)];
      const ra = prepareAuditBatch("i_chng", a, 0, 100) as Extract<
        ReturnType<typeof prepareAuditBatch>,
        { kind: "batch" }
      >;
      const rb = prepareAuditBatch("i_chng", b, 0, 100) as Extract<
        ReturnType<typeof prepareAuditBatch>,
        { kind: "batch" }
      >;
      expect(ra.sha256).not.toBe(rb.sha256);
      expect(ra.objectKey).not.toBe(rb.objectKey);
    });
  });
});
