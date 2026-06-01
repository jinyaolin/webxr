import {
  initialReviewRecord,
  reduce,
} from "../review/review-workflow.js";
import type {
  ReviewRecord,
  ReviewEvent,
  ReviewStatus,
  ReviewDecision,
} from "../review/review-workflow.js";
import { assertSafeIdentifier } from "./queryable.js";
import type { Queryable } from "./queryable.js";

/**
 * PostgreSQL adapter for the review/approval lifecycle — the persistent half of
 * the pure `review-workflow` brain (FR-R1/R2/R3, 必守原則「核可後腳本始可下發」).
 *
 * The pure module is a clock-free `reduce` over a single script's {@link ReviewRecord}
 * (the §5.2 T1 tier); its doc names the persistence target as a "PostgreSQL JSONB"
 * reviews table. This is that adapter. Same seam discipline as `ws` / the z.ai
 * client / {@link import("./pg-scene-repository.js").PgSceneRepository}: it does real
 * I/O, pulls a DB driver, and therefore lives OUTSIDE the barrel. The database is
 * injected as a {@link Queryable}, so the transition + row-mapping logic is
 * unit-testable with a fake (no Postgres), and a single env-gated live test
 * exercises the real driver.
 *
 * **The transition logic stays in the pure brain.** {@link PgReviewStore.dispatch}
 * loads the current record (or onboards a fresh draft for an unknown script),
 * applies the pure {@link reduce}, and persists the result. The DB never encodes a
 * state-machine rule — it only stores the record `reduce` produced. So both safety
 * invariants hold unchanged across the boundary: the validation gate (an
 * unvalidated draft can't be submitted) and "edits don't auto-deploy"
 * (`approvedVersion` tracks the last approved revision, untouched by a later edit
 * or rejection).
 *
 * **No-op writes are skipped.** `reduce` returns the *same reference* for a no-op
 * or invalid transition; `dispatch` only writes when the record actually changed —
 * except for a brand-new script, which is always persisted even if its first event
 * is a no-op (onboarding), mirroring the `review-queue` brain's `dispatch`.
 *
 * **Concurrency.** `dispatch` is a read-modify-write (load → reduce → upsert), so
 * two concurrent events on the *same* `script_id` could interleave. Review records
 * are per-script and low-contention, but if you expect concurrent decisions on one
 * script, serialise per-`script_id` (e.g. a transaction with `SELECT … FOR UPDATE`
 * or an advisory lock) at the call site.
 */

/** A row as selected from the reviews table (jsonb decision already parsed). */
type ReviewRow = {
  script_id: string;
  status: string;
  version: number | string;
  approved_version: number | string | null;
  decision: ReviewDecision | null;
};

export interface PgReviewStoreOptions {
  /**
   * Table name (default `"review_records"`). Validated as a plain SQL identifier
   * before interpolation; useful to point an integration test at a throwaway table.
   */
  readonly table?: string;
}

/** Columns selected for a {@link ReviewRecord} (stable order). */
const REVIEW_COLS = "script_id, status, version, approved_version, decision";

/** Map a DB row to the brain's {@link ReviewRecord}. */
function mapRecord(row: ReviewRow): ReviewRecord {
  return {
    scriptId: row.script_id,
    status: row.status as ReviewStatus,
    version: Number(row.version),
    approvedVersion: row.approved_version === null ? null : Number(row.approved_version),
    // jsonb is parsed by pg; a SQL NULL decision comes back as JS null.
    decision: row.decision ?? null,
  };
}

export class PgReviewStore {
  private readonly q: Queryable;
  private readonly table: string;

  constructor(q: Queryable, options: PgReviewStoreOptions = {}) {
    this.q = q;
    this.table = assertSafeIdentifier(options.table ?? "review_records");
  }

  /** The `CREATE TABLE` DDL for this store's table (idempotent). */
  schemaSQL(): string {
    return `CREATE TABLE IF NOT EXISTS ${this.table} (
  script_id        text        PRIMARY KEY,
  status           text        NOT NULL,
  version          integer     NOT NULL,
  approved_version integer,
  decision         jsonb,
  updated_at       timestamptz NOT NULL DEFAULT now()
)`;
  }

  /** Create the table if it does not exist (run once at startup / in tests). */
  async ensureSchema(): Promise<void> {
    await this.q.query(this.schemaSQL());
  }

  /** Load a script's review record, or `undefined` if it has never been tracked. */
  async get(scriptId: string): Promise<ReviewRecord | undefined> {
    const { rows } = await this.q.query<ReviewRow>(
      `SELECT ${REVIEW_COLS} FROM ${this.table} WHERE script_id = $1`,
      [scriptId],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapRecord(row);
  }

  /**
   * Apply a {@link ReviewEvent} through the pure {@link reduce} and persist the
   * result. An unknown script is onboarded as a fresh draft first (so its first
   * event — usually `submit` — has a record to act on). A genuine no-op on an
   * already-tracked script writes nothing and returns the unchanged record.
   */
  async dispatch(scriptId: string, event: ReviewEvent): Promise<ReviewRecord> {
    const existing = await this.get(scriptId);
    const current = existing ?? initialReviewRecord(scriptId);
    const next = reduce(current, event);
    // Already tracked + reduce no-op (same ref) ⇒ nothing changed, skip the write.
    if (existing !== undefined && next === current) return next;
    await this.upsert(next);
    return next;
  }

  /** Insert-or-update a record (the persistence primitive behind `dispatch`). */
  private async upsert(record: ReviewRecord): Promise<void> {
    await this.q.query(
      `INSERT INTO ${this.table} (script_id, status, version, approved_version, decision)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (script_id) DO UPDATE SET
         status = EXCLUDED.status,
         version = EXCLUDED.version,
         approved_version = EXCLUDED.approved_version,
         decision = EXCLUDED.decision,
         updated_at = now()`,
      [
        record.scriptId,
        record.status,
        record.version,
        record.approvedVersion,
        record.decision === null ? null : JSON.stringify(record.decision),
      ],
    );
  }

  /** Every tracked review record, sorted by script id for a stable listing. */
  async list(): Promise<ReviewRecord[]> {
    const { rows } = await this.q.query<ReviewRow>(
      `SELECT ${REVIEW_COLS} FROM ${this.table} ORDER BY script_id ASC`,
    );
    return rows.map(mapRecord);
  }

  /** Remove a script's review record. Returns whether a row existed. */
  async delete(scriptId: string): Promise<boolean> {
    const { rows } = await this.q.query<{ script_id: string }>(
      `DELETE FROM ${this.table} WHERE script_id = $1 RETURNING script_id`,
      [scriptId],
    );
    return rows.length > 0;
  }
}
