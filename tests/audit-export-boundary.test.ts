import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  prepareAuditBatch,
  AuditExportError,
} from "../shared/audit-export";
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

const VALID_OP = "op_1234567890abcdef";
const VALID_RECORD_ID = "p_demo";

describe("prepareAuditBatch boundary regressions", () => {
  describe("1. trailing line terminators on identifiers", () => {
    const suffixes = [
      ["LF", "\n"],
      ["CR", "\r"],
      ["Unicode line separator", "\u2028"],
      ["Unicode paragraph separator", "\u2029"],
    ] as const;

    for (const [label, suffix] of suffixes) {
      it(`rejects inquiry ID with trailing ${label} rather than normalizing`, () => {
        const events = [baseEvent(1, 1000)];
        const bad = "i_id" + suffix;
        expect(() => prepareAuditBatch(bad, events, 0, 1)).toThrow(
          AuditExportError,
        );
        expect(() => prepareAuditBatch(bad, events, 0, 1)).toThrow(
          /inquiryId/,
        );
      });

      it(`omits operation ID with trailing ${label} from content`, () => {
        const events: AuditEvent[] = [
          {
            ...baseEvent(1, 1000),
            operationId: VALID_OP + suffix,
          },
        ];
        const r = prepareAuditBatch("i_op_boundary", events, 0, 1);
        expect(r.kind).toBe("batch");
        const b = r as Extract<typeof r, { kind: "batch" }>;
        const parsed = JSON.parse(b.content);
        expect(parsed.events[0].operationId).toBeUndefined();
        expect(b.content).not.toContain(VALID_OP + suffix);
        expect(b.content).not.toContain(suffix);
      });

      it(`omits source record ID with trailing ${label} from content`, () => {
        const events: AuditEvent[] = [
          {
            ...baseEvent(1, 1000),
            records: [
              {
                id: VALID_RECORD_ID + suffix,
                version: 1,
                fields: [],
              } as unknown,
            ] as unknown as AuditEvent["records"],
          },
        ];
        const r = prepareAuditBatch("i_rec_boundary", events, 0, 1);
        expect(r.kind).toBe("batch");
        const b = r as Extract<typeof r, { kind: "batch" }>;
        const parsed = JSON.parse(b.content);
        expect(parsed.events[0].records).toBeUndefined();
        expect(b.content).not.toContain(VALID_RECORD_ID + suffix);
        expect(b.content).not.toContain(suffix);
        // Input unchanged.
        expect(events[0].records![0]).toEqual({
          id: VALID_RECORD_ID + suffix,
          version: 1,
          fields: [],
        });
      });
    }

    it("normal canonical IDs still survive", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          operationId: VALID_OP,
          records: [
            { id: VALID_RECORD_ID, version: 1, fields: [] },
          ] as unknown as AuditEvent["records"],
        },
      ];
      const r = prepareAuditBatch("i_normal", events, 0, 1);
      expect(r.kind).toBe("batch");
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      expect(parsed.events[0].operationId).toBe(VALID_OP);
      expect(parsed.events[0].records).toEqual([
        { id: VALID_RECORD_ID, version: 1 },
      ]);
    });
  });

  describe("2. parameterized invalid scalars", () => {
    const badTimestamps = [
      ["-1", -1],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["fractional 1.5", 1.5],
      ["unsafe big", Number.MAX_SAFE_INTEGER + 1],
    ] as const;
    const badSeqs = [
      ["0", 0],
      ["-1", -1],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["fractional 1.5", 1.5],
      ["unsafe big", Number.MAX_SAFE_INTEGER + 1],
    ] as const;
    const badCursors = [
      ["-1", -1],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["fractional 1.5", 1.5],
      ["unsafe big", Number.MAX_SAFE_INTEGER + 1],
    ] as const;
    const badLimits = [
      ["0", 0],
      ["101", 101],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["fractional 1.5", 1.5],
    ] as const;

    for (const [label, val] of badTimestamps) {
      it(`rejects timestamp ${label}`, () => {
        const events = [{ ...baseEvent(1, val as number) }];
        expect(() => prepareAuditBatch("i_ts", events, 0, 1)).toThrow(
          AuditExportError,
        );
        expect(() => prepareAuditBatch("i_ts", events, 0, 1)).toThrow(
          /timestamp/,
        );
      });
    }
    for (const [label, val] of badSeqs) {
      it(`rejects seq ${label} (does not require chronological timestamp order)`, () => {
        const events = [{ ...baseEvent(val as number, 1000) }];
        expect(() => prepareAuditBatch("i_seq", events, 0, 1)).toThrow(
          AuditExportError,
        );
        expect(() => prepareAuditBatch("i_seq", events, 0, 1)).toThrow(/seq/);
      });
    }
    for (const [label, val] of badCursors) {
      it(`rejects cursor ${label}`, () => {
        const events = [baseEvent(1, 1000)];
        expect(() =>
          prepareAuditBatch("i_cur", events, val as number, 1),
        ).toThrow(AuditExportError);
        expect(() =>
          prepareAuditBatch("i_cur", events, val as number, 1),
        ).toThrow(/cursor/);
      });
    }
    for (const [label, val] of badLimits) {
      it(`rejects limit ${label}`, () => {
        const events = [baseEvent(1, 1000)];
        expect(() =>
          prepareAuditBatch("i_lim", events, 0, val as number),
        ).toThrow(AuditExportError);
        expect(() =>
          prepareAuditBatch("i_lim", events, 0, val as number),
        ).toThrow(/limit/);
      });
    }

    it("accepts out-of-order timestamps (chronological monotonicity not required)", () => {
      const events = [baseEvent(1, 5000), baseEvent(2, 1000)];
      const r = prepareAuditBatch("i_ts_order", events, 0, 1);
      expect(r.kind).toBe("batch");
    });
  });

  describe("3. malformed audit/event and cursor/empty guarantees", () => {
    it("rejects null audit", () => {
      expect(() =>
        prepareAuditBatch("i_null", null as unknown as AuditEvent[], 0, 1),
      ).toThrow(AuditExportError);
    });
    it("rejects non-array audit", () => {
      expect(() =>
        prepareAuditBatch("i_str", "x" as unknown as AuditEvent[], 0, 1),
      ).toThrow(AuditExportError);
    });
    it("rejects null event", () => {
      const events = [null as unknown as AuditEvent];
      expect(() => prepareAuditBatch("i_null_ev", events, 0, 1)).toThrow(
        AuditExportError,
      );
    });
    it("rejects array as event", () => {
      const events = [[] as unknown as AuditEvent];
      expect(() => prepareAuditBatch("i_arr_ev", events, 0, 1)).toThrow(
        AuditExportError,
      );
    });
    it("empty audit with cursor 0 is kind empty with cursor 0 and no content/objectKey", () => {
      const r = prepareAuditBatch("i_empty", [], 0, 1);
      expect(r.kind).toBe("empty");
      const e = r as Extract<typeof r, { kind: "empty" }>;
      expect(e.nextCursor).toBe(0);
      expect((e as object as Record<string, unknown>).objectKey).toBeUndefined();
      expect((e as object as Record<string, unknown>).content).toBeUndefined();
    });
    it("cursor ahead on empty audit is rejected", () => {
      expect(() => prepareAuditBatch("i_empty_ahead", [], 1, 1)).toThrow(
        AuditExportError,
      );
    });
    it("cursor ahead on nonempty audit is rejected", () => {
      const events = [baseEvent(1, 1000)];
      expect(() => prepareAuditBatch("i_ahead", events, 2, 1)).toThrow(
        AuditExportError,
      );
    });
    it("every gap result has no content/objectKey and cursor unchanged", () => {
      const events = [baseEvent(3, 3000), baseEvent(4, 4000)];
      const r = prepareAuditBatch("i_gap_clean", events, 0, 1);
      expect(r.kind).toBe("gap");
      const g = r as Extract<typeof r, { kind: "gap" }>;
      expect(g.nextCursor).toBe(0);
      expect((g as object as Record<string, unknown>).objectKey).toBeUndefined();
      expect((g as object as Record<string, unknown>).content).toBeUndefined();
    });
    it("every empty-terminal result has no content/objectKey and cursor unchanged", () => {
      const events = [baseEvent(1, 1000)];
      const r = prepareAuditBatch("i_term", events, 1, 1);
      expect(r.kind).toBe("empty");
      const e = r as Extract<typeof r, { kind: "empty" }>;
      expect(e.nextCursor).toBe(1);
      expect((e as object as Record<string, unknown>).objectKey).toBeUndefined();
      expect((e as object as Record<string, unknown>).content).toBeUndefined();
    });
  });

  describe("4. record inspection bounded to first 32", () => {
    function build32InvalidThenValid(): AuditEvent[] {
      const records: unknown[] = [];
      for (let i = 0; i < 32; i++) {
        records.push({ id: `bad${i}`, version: 1, fields: [] });
      }
      records.push({ id: "p_late", version: 1, fields: [] });
      return [
        {
          ...baseEvent(1, 1000),
          records: records as unknown as AuditEvent["records"],
        },
      ];
    }

    it("valid record after 32 invalid entries is not exported", () => {
      const events = build32InvalidThenValid();
      const r = prepareAuditBatch("i_cap", events, 0, 1);
      expect(r.kind).toBe("batch");
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      expect(parsed.events[0].records).toBeUndefined();
      expect(b.content).not.toContain("p_late");
      expect(b.content).not.toContain("bad0");
    });

    it("index 32 getter that throws is never visited", () => {
      const records = new Proxy(
        Array.from({ length: 33 }, (_, i) => ({ id: "bad", version: 1 })),
        {
          get(target, prop, recv) {
            if (prop === "32") {
              throw new Error("index 32 visited");
            }
            return Reflect.get(target, prop, recv);
          },
        },
      ) as unknown as AuditEvent["records"];
      const events: AuditEvent[] = [{ ...baseEvent(1, 1000), records }];
      const r = prepareAuditBatch("i_proxy", events, 0, 1);
      expect(r.kind).toBe("batch");
    });

    it("input array and records remain unchanged after capped inspection", () => {
      const events = build32InvalidThenValid();
      const snapshot = JSON.stringify(events);
      prepareAuditBatch("i_cap_nomut", events, 0, 1);
      expect(JSON.stringify(events)).toBe(snapshot);
    });
  });

  describe("5. batch sha256/objectKey equality and privacy/no-mutation", () => {
    it("sha256 equals createHash over the returned content and objectKey contains the exact digest/range", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          operationId: VALID_OP,
          records: [{ id: "p_demo", version: 7, fields: [] }] as unknown as AuditEvent["records"],
        },
        baseEvent(2, 2000),
      ];
      const r = prepareAuditBatch("i_hash", events, 0, 100);
      expect(r.kind).toBe("batch");
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const digest = createHash("sha256").update(b.content, "utf8").digest("hex");
      expect(b.sha256).toBe(digest);
      expect(b.objectKey).toBe(`audit/i_hash/${b.fromSeq}-${b.toSeq}-${digest}.json`);
      expect(b.fromSeq).toBe(1);
      expect(b.toSeq).toBe(2);
    });

    it("content excludes private/nested values under criteria/records.fields and input is not mutated", () => {
      const events: AuditEvent[] = [
        {
          ...baseEvent(1, 1000),
          detail: "raw secret",
          criteria: { dangerous: "leak" },
          fieldsRetrieved: ["ssn"],
          fieldsExposed: ["phone"],
          records: [
            { id: "p_demo", version: 1, fields: ["secret-field"] } as unknown,
          ] as unknown as AuditEvent["records"],
        },
      ];
      const snapshot = JSON.stringify(events);
      const r = prepareAuditBatch("i_priv2", events, 0, 1);
      expect(r.kind).toBe("batch");
      const b = r as Extract<typeof r, { kind: "batch" }>;
      const parsed = JSON.parse(b.content);
      expect(parsed.events[0].records).toEqual([{ id: "p_demo", version: 1 }]);
      expect(parsed.events[0].records[0].fields).toBeUndefined();
      for (const forbidden of [
        "raw secret",
        "secret-field",
        "ssn",
        "phone",
        "dangerous",
        "leak",
      ]) {
        expect(b.content).not.toContain(forbidden);
      }
      expect(JSON.stringify(events)).toBe(snapshot);
    });
  });
});
