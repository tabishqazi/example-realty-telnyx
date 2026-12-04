/**
 * Pure, deterministic preparation of privacy-safe audit batches for a future
 * private archive. This is Phase 7 preparation only: it does not upload, delete,
 * advance durable checkpoints, or complete Phase 7.
 */
import { createHash } from "node:crypto";
import type { AuditEvent } from "./types";

/** Fixed application purpose codes. */
const PURPOSE_CODES = new Set<string>([
  "initialize",
  "tool-access",
  "requirements-update",
  "search-properties",
  "property-details",
  "visit-slot-validation",
  "proposal-validation",
  "booking-validation",
  "visit-slots",
  "prepare-visit",
  "confirm-proposal",
  "confirmation-withdrawn",
  "dispatch-claim",
  "booking-outcome",
  "callback-claim",
  "callback-acknowledged",
  "policy-rejected",
  "recovery-retry",
  "recovery-stalled",
  "recovery-settled",
]);

const OUTCOME_CODES = ["ok", "rejected", "error"] as const;
type OutcomeCode = (typeof OUTCOME_CODES)[number];

/**
 * Anchors that prevent `$` from matching before trailing line terminators.
 * Validates the ENTIRE string; unsafe characters are never normalized away.
 */
const INQUIRY_ID_RE = /^i_[A-Za-z0-9_-]{1,100}$/u;
const OPERATION_ID_RE = /^(?:op_|cbop_)[a-f0-9]{16,64}$/u;

const MAX_AUDIT = 500;
const MAX_LIMIT = 100;
const MIN_LIMIT = 1;
const MAX_RECORDS_PER_EVENT = 32;

/** Safe source record ID prefixes. */
const SAFE_PREFIXES = ["p_", "s_", "visit_", "cb_", "op_", "cbop_"];

/**
 * Classifies validation faults without echoing raw input.
 */
export class AuditExportError extends Error {
  readonly code:
    | "inquiryId"
    | "audit"
    | "seq"
    | "timestamp"
    | "event"
    | "cursor"
    | "limit";
  constructor(
    code:
      | "inquiryId"
      | "audit"
      | "seq"
      | "timestamp"
      | "event"
      | "cursor"
      | "limit",
  ) {
    super(`audit export rejected: ${code}`);
    this.name = "AuditExportError";
    this.code = code;
  }
}

function isSafeInteger(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n <= Number.MAX_SAFE_INTEGER &&
    n >= Number.MIN_SAFE_INTEGER
  );
}

/** Entire-string match; rejects trailing line terminators and separators. */
function fullMatch(re: RegExp, s: string): boolean {
  const m = re.exec(s);
  return m !== null && m[0] === s && (m.index ?? 0) === 0;
}

function isValidInquiryId(id: unknown): id is string {
  return typeof id === "string" && fullMatch(INQUIRY_ID_RE, id);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A validated safe source record identifier. */
function isSafeRecordId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  if (id.length === 0 || id.length > 128) return false;
  for (const prefix of SAFE_PREFIXES) {
    if (id.startsWith(prefix)) {
      const pattern = new RegExp(
        `^${escapeRegExp(prefix)}[A-Za-z0-9_-]{1,118}$`,
        "u",
      );
      return fullMatch(pattern, id);
    }
  }
  return false;
}

/** Sanitize purpose to a fixed code, otherwise 'other'. Never echo free text. */
function sanitizePurpose(p: unknown): string {
  return typeof p === "string" && (PURPOSE_CODES as Set<string>).has(p)
    ? p
    : "other";
}

/** Sanitize outcome via explicit equality narrowing. Never echo free text. */
function sanitizeOutcome(o: unknown): OutcomeCode | "unknown" {
  if (o === "ok") return "ok";
  if (o === "rejected") return "rejected";
  if (o === "error") return "error";
  return "unknown";
}

/** Operation ID only when structurally safe; otherwise omitted. */
function sanitizeOperationId(id: unknown): string | undefined {
  return typeof id === "string" && fullMatch(OPERATION_ID_RE, id)
    ? id
    : undefined;
}

/** Sanitize records: only safe IDs + positive safe-integer versions. */
function sanitizeRecords(
  records: unknown,
): Array<{ id: string; version: number }> | undefined {
  if (!Array.isArray(records)) return undefined;
  const out: Array<{ id: string; version: number }> = [];
  for (let i = 0; i < records.length && i < MAX_RECORDS_PER_EVENT; i++) {
    const r = records[i];
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    const rec = r as { id?: unknown; version?: unknown };
    if (!isSafeRecordId(rec.id)) continue;
    if (!isSafeInteger(rec.version) || (rec.version as number) <= 0) continue;
    out.push({ id: rec.id, version: rec.version });
    if (out.length === MAX_RECORDS_PER_EVENT) break;
  }
  return out.length > 0 ? out : undefined;
}

/** Build a privacy-projected envelope with canonical field order. */
function buildEnvelope(
  inquiryId: string,
  fromSeq: number,
  toSeq: number,
  selected: AuditEvent[],
): {
  schema: 1;
  inquiryId: string;
  fromSeq: number;
  toSeq: number;
  events: Array<{
    seq: number;
    at: number;
    purpose: string;
    outcome: "ok" | "rejected" | "error" | "unknown";
    operationId?: string;
    records?: Array<{ id: string; version: number }>;
  }>;
} {
  const events = selected.map((e) => {
    const entry: {
      seq: number;
      at: number;
      purpose: string;
      outcome: "ok" | "rejected" | "error" | "unknown";
      operationId?: string;
      records?: Array<{ id: string; version: number }>;
    } = {
      seq: e.seq,
      at: e.at,
      purpose: sanitizePurpose(e.purpose),
      outcome: sanitizeOutcome(e.outcome),
    };
    const opId = sanitizeOperationId(e.operationId);
    if (opId !== undefined) entry.operationId = opId;
    const recs = sanitizeRecords(e.records);
    if (recs !== undefined) entry.records = recs;
    return entry;
  });
  return { schema: 1, inquiryId, fromSeq, toSeq, events };
}

/** Stable deterministic JSON serializer. */
function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = sortKeys(obj[k]);
    return out;
  }
  return value;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export type AuditBatchResult =
  | { kind: "empty"; nextCursor: number }
  | { kind: "gap"; expectedSeq: number; actualSeq: number; nextCursor: number }
  | {
      kind: "batch";
      fromSeq: number;
      toSeq: number;
      nextCursor: number;
      highWaterSeq: number;
      hasMore: boolean;
      content: string;
      sha256: string;
      objectKey: string;
    };

/**
 * Prepare a privacy-safe audit batch for a future private archive. The result
 * is a PROPOSED checkpoint only. Durable upload/commit occurs in future
 * integration. This function never mutates the input array or events.
 */
export function prepareAuditBatch(
  inquiryId: string,
  audit: readonly AuditEvent[],
  afterSeq: number,
  limit = 100,
): AuditBatchResult {
  if (!isValidInquiryId(inquiryId)) throw new AuditExportError("inquiryId");
  if (!Array.isArray(audit)) throw new AuditExportError("audit");
  if (audit.length > MAX_AUDIT) throw new AuditExportError("audit");
  if (!isSafeInteger(afterSeq) || afterSeq < 0) {
    throw new AuditExportError("cursor");
  }
  if (
    !Number.isInteger(limit) ||
    limit < MIN_LIMIT ||
    limit > MAX_LIMIT
  ) {
    throw new AuditExportError("limit");
  }

  // Validate full retained audit ordering up front.
  let prevSeq = 0;
  const seenSeqs = new Set<number>();
  for (const e of audit) {
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      throw new AuditExportError("event");
    }
    if (!isSafeInteger(e.seq) || e.seq <= 0) {
      throw new AuditExportError("seq");
    }
    if (seenSeqs.has(e.seq)) throw new AuditExportError("seq");
    seenSeqs.add(e.seq);
    if (e.seq <= prevSeq) throw new AuditExportError("seq");
    prevSeq = e.seq;
    if (!isSafeInteger(e.at) || (e.at as number) < 0) {
      throw new AuditExportError("timestamp");
    }
  }

  const highWaterSeq = audit.length > 0 ? audit[audit.length - 1].seq : 0;

  if (afterSeq > highWaterSeq) throw new AuditExportError("cursor");

  // Structured copy of candidates strictly greater than afterSeq.
  const candidates: AuditEvent[] = [];
  for (const e of audit) {
    if (e.seq > afterSeq) candidates.push(e);
  }

  if (candidates.length === 0) {
    return { kind: "empty", nextCursor: afterSeq };
  }

  // The next requested sequence must be exactly afterSeq + 1.
  const expectedFirst = afterSeq + 1;
  if (candidates[0].seq !== expectedFirst) {
    return {
      kind: "gap",
      expectedSeq: expectedFirst,
      actualSeq: candidates[0].seq,
      nextCursor: afterSeq,
    };
  }

  // Select up to limit consecutive events, also detecting interior gaps.
  const selected: AuditEvent[] = [];
  let curSeq = afterSeq;
  for (const e of candidates) {
    if (selected.length === limit) break;
    if (e.seq !== curSeq + 1) {
      return {
        kind: "gap",
        expectedSeq: curSeq + 1,
        actualSeq: e.seq,
        nextCursor: afterSeq,
      };
    }
    selected.push(e);
    curSeq = e.seq;
  }

  if (selected.length === 0) {
    return { kind: "empty", nextCursor: afterSeq };
  }

  const fromSeq = selected[0].seq;
  const toSeq = selected[selected.length - 1].seq;
  const nextCursor = toSeq;

  const remaining = candidates.length - selected.length;
  const hasMore = remaining > 0;

  const envelope = buildEnvelope(inquiryId, fromSeq, toSeq, selected);
  const content = stableStringify(envelope);
  const sha256 = sha256Hex(content);
  const objectKey = `audit/${inquiryId}/${fromSeq}-${toSeq}-${sha256}.json`;

  return {
    kind: "batch",
    fromSeq,
    toSeq,
    nextCursor,
    highWaterSeq,
    hasMore,
    content,
    sha256,
    objectKey,
  };
}
