import { describe, it, expect } from "vitest";
import { PgReviewStore } from "./pg-review-store.js";
import type { Queryable } from "./queryable.js";

/**
 * Headless tests for the PostgreSQL review-store adapter. The database is injected
 * as a fake {@link Queryable}, so we exercise the SQL-building, parameter binding,
 * row→{@link import("../review/review-workflow.js").ReviewRecord} mapping, and the
 * load → pure-`reduce` → persist transition logic with NO Postgres — the same seam
 * discipline the z.ai client uses (injected `fetch`). The real driver is exercised
 * by the env-gated live test at the bottom, which `npm run verify` never runs.
 */

type Call = { text: string; params: ReadonlyArray<unknown> | undefined };

/**
 * A scripted fake DB. `push(rows)` queues the rows the *next* `query` call returns;
 * each call is recorded in `calls` so a test can assert the SQL fragment + the full
 * parameter array. Unscripted calls return no rows (the empty/not-found path).
 */
class FakeQueryable implements Queryable {
  readonly calls: Call[] = [];
  private readonly queue: unknown[][] = [];

  push(rows: unknown[]): this {
    this.queue.push(rows);
    return this;
  }

  query<R = Record<string, unknown>>(
    text: string,
    params?: ReadonlyArray<unknown>,
  ): Promise<{ rows: R[] }> {
    this.calls.push({ text, params });
    const rows = (this.queue.shift() ?? []) as R[];
    return Promise.resolve({ rows });
  }

  /** Convenience: the last recorded call. */
  last(): Call {
    const c = this.calls[this.calls.length - 1];
    if (c === undefined) throw new Error("no calls recorded");
    return c;
  }
}

describe("PgReviewStore — constructor + schema", () => {
  it("defaults to the review_records table and emits idempotent DDL", async () => {
    const q = new FakeQueryable();
    const store = new PgReviewStore(q);
    expect(store.schemaSQL()).toContain("CREATE TABLE IF NOT EXISTS review_records");
    expect(store.schemaSQL()).toContain("script_id        text        PRIMARY KEY");
    expect(store.schemaSQL()).toContain("decision         jsonb");
    await store.ensureSchema();
    expect(q.last().text).toContain("CREATE TABLE IF NOT EXISTS review_records");
  });

  it("honours a custom (safe) table name", () => {
    const store = new PgReviewStore(new FakeQueryable(), { table: "my_reviews" });
    expect(store.schemaSQL()).toContain("CREATE TABLE IF NOT EXISTS my_reviews");
  });

  it("rejects an unsafe table name (SQL-identifier guard)", () => {
    expect(() => new PgReviewStore(new FakeQueryable(), { table: "reviews; DROP TABLE x" }))
      .toThrow(/unsafe SQL identifier/);
    expect(() => new PgReviewStore(new FakeQueryable(), { table: "a b" })).toThrow();
  });
});

describe("PgReviewStore — get", () => {
  it("maps a row to a ReviewRecord and binds the script id", async () => {
    const q = new FakeQueryable().push([
      { script_id: "s", status: "pending", version: 2, approved_version: null, decision: null },
    ]);
    const store = new PgReviewStore(q);

    const rec = await store.get("s");
    expect(rec).toEqual({
      scriptId: "s",
      status: "pending",
      version: 2,
      approvedVersion: null,
      decision: null,
    });
    const call = q.last();
    expect(call.text).toContain("SELECT script_id, status, version, approved_version, decision");
    expect(call.text).toContain("WHERE script_id = $1");
    expect(call.params).toEqual(["s"]);
  });

  it("returns the parsed jsonb decision and approvedVersion when present", async () => {
    const decision = { outcome: "approved", reviewer: "rev-1", version: 3 };
    const q = new FakeQueryable().push([
      { script_id: "s", status: "approved", version: 3, approved_version: 3, decision },
    ]);
    const store = new PgReviewStore(q);

    const rec = await store.get("s");
    expect(rec?.approvedVersion).toBe(3);
    expect(rec?.decision).toEqual(decision);
  });

  it("returns undefined when the script has never been tracked", async () => {
    const store = new PgReviewStore(new FakeQueryable());
    expect(await store.get("ghost")).toBeUndefined();
  });

  it("Number()s version + approved_version even if the driver hands back strings", async () => {
    const q = new FakeQueryable().push([
      { script_id: "s", status: "approved", version: "7", approved_version: "3", decision: null },
    ]);
    const store = new PgReviewStore(q);
    const rec = await store.get("s");
    expect(rec?.version).toBe(7);
    expect(rec?.approvedVersion).toBe(3);
  });
});

describe("PgReviewStore — dispatch (load → pure reduce → persist)", () => {
  it("onboards an unknown script and advances it through the pure reduce", async () => {
    // get → empty (unknown); submit(validated) → pending.
    const q = new FakeQueryable();
    const store = new PgReviewStore(q);

    const rec = await store.dispatch("s", { type: "submit", validated: true });
    expect(rec).toEqual({
      scriptId: "s",
      status: "pending",
      version: 1,
      approvedVersion: null,
      decision: null,
    });
    // Two queries: the load (SELECT) then the upsert (INSERT … ON CONFLICT).
    expect(q.calls).toHaveLength(2);
    expect(q.calls[0]!.text).toContain("SELECT");
    const upsert = q.calls[1]!;
    expect(upsert.text).toContain("INSERT INTO review_records");
    expect(upsert.text).toContain("ON CONFLICT (script_id) DO UPDATE");
    expect(upsert.text).toContain("$5::jsonb");
    // decision is null → SQL NULL param (not the string "null").
    expect(upsert.params).toEqual(["s", "pending", 1, null, null]);
  });

  it("persists an approve, stamping approvedVersion + the jsonb decision", async () => {
    const q = new FakeQueryable().push([
      { script_id: "s", status: "pending", version: 2, approved_version: null, decision: null },
    ]);
    const store = new PgReviewStore(q);

    const rec = await store.dispatch("s", { type: "approve", reviewer: "rev-1" });
    expect(rec.status).toBe("approved");
    expect(rec.approvedVersion).toBe(2);
    expect(rec.decision).toEqual({ outcome: "approved", reviewer: "rev-1", version: 2 });

    expect(q.calls).toHaveLength(2);
    const upsert = q.calls[1]!;
    expect(upsert.params).toEqual([
      "s",
      "approved",
      2,
      2,
      JSON.stringify({ outcome: "approved", reviewer: "rev-1", version: 2 }),
    ]);
  });

  it("skips the write on a genuine no-op for an already-tracked script", async () => {
    // edit on an open draft is a no-op (reduce returns the same record).
    const q = new FakeQueryable().push([
      { script_id: "s", status: "draft", version: 1, approved_version: null, decision: null },
    ]);
    const store = new PgReviewStore(q);

    const rec = await store.dispatch("s", { type: "edit" });
    expect(rec.status).toBe("draft");
    expect(rec.version).toBe(1);
    // Only the load ran — no upsert, because nothing changed.
    expect(q.calls).toHaveLength(1);
    expect(q.calls[0]!.text).toContain("SELECT");
  });

  it("still persists a brand-new script even when its first event is a no-op (onboarding)", async () => {
    // edit on a fresh draft is a reduce no-op, but the script is unknown → onboard.
    const q = new FakeQueryable();
    const store = new PgReviewStore(q);

    const rec = await store.dispatch("s", { type: "edit" });
    expect(rec).toEqual({
      scriptId: "s",
      status: "draft",
      version: 1,
      approvedVersion: null,
      decision: null,
    });
    expect(q.calls).toHaveLength(2); // load + onboarding upsert
    expect(q.calls[1]!.params).toEqual(["s", "draft", 1, null, null]);
  });

  it("reopening a rejected revision bumps the version but preserves approvedVersion (edits don't auto-deploy)", async () => {
    const q = new FakeQueryable().push([
      {
        script_id: "s",
        status: "rejected",
        version: 2,
        approved_version: 1,
        decision: { outcome: "rejected", reviewer: "r", reason: "no", version: 2 },
      },
    ]);
    const store = new PgReviewStore(q);

    const rec = await store.dispatch("s", { type: "edit" });
    expect(rec.status).toBe("draft");
    expect(rec.version).toBe(3);
    expect(rec.approvedVersion).toBe(1); // last approved revision stays deployable
    expect(rec.decision).toBeNull();
    expect(q.calls[1]!.params).toEqual(["s", "draft", 3, 1, null]);
  });
});

describe("PgReviewStore — list + delete", () => {
  it("list maps all rows and keeps DB (script-id) order", async () => {
    const q = new FakeQueryable().push([
      { script_id: "a", status: "draft", version: 1, approved_version: null, decision: null },
      {
        script_id: "b",
        status: "approved",
        version: 2,
        approved_version: 2,
        decision: { outcome: "approved", reviewer: "rev", version: 2 },
      },
    ]);
    const store = new PgReviewStore(q);

    const all = await store.list();
    expect(all.map((r) => r.scriptId)).toEqual(["a", "b"]);
    expect(all[1]?.approvedVersion).toBe(2);
    expect(all[1]?.decision).toEqual({ outcome: "approved", reviewer: "rev", version: 2 });
    expect(q.last().text).toContain("ORDER BY script_id ASC");
  });

  it("delete returns true when a row existed, false otherwise", async () => {
    const q = new FakeQueryable().push([{ script_id: "s" }]);
    const store = new PgReviewStore(q);
    expect(await store.delete("s")).toBe(true);
    expect(q.last().text).toContain("DELETE FROM review_records");
    expect(q.last().params).toEqual(["s"]);

    const store2 = new PgReviewStore(new FakeQueryable());
    expect(await store2.delete("ghost")).toBe(false);
  });
});

/**
 * LIVE integration test against a real PostgreSQL. Skipped unless DATABASE_URL is
 * set, so `npm run verify` never touches a database. Run manually with:
 *   DATABASE_URL='postgres://…' npx vitest run src/db/pg-review-store.test.ts
 *
 * Uses a throwaway table (`pg_review_store_livetest`), dropped before and after,
 * and exercises the full lifecycle + the two safety invariants (validation gate,
 * edits-don't-auto-deploy) and the jsonb decision round-trip against the real
 * driver — the half headless tests can't reach.
 */
describe("PgReviewStore — LIVE (env-gated, skipped in verify)", () => {
  const TABLE = "pg_review_store_livetest";

  it.skipIf(!process.env["DATABASE_URL"])(
    "round-trips the review lifecycle against real Postgres",
    async () => {
      const pg = (await import("pg")).default;
      const pool = new pg.Pool({ connectionString: process.env["DATABASE_URL"] });
      const q: Queryable = {
        async query<R = Record<string, unknown>>(
          text: string,
          params?: ReadonlyArray<unknown>,
        ): Promise<{ rows: R[] }> {
          const res = await pool.query(text, params ? ([...params] as unknown[]) : undefined);
          // Adapter boundary: pg hands back untyped rows; our row types describe the SELECT.
          return { rows: res.rows as unknown as R[] };
        },
      };
      const store = new PgReviewStore(q, { table: TABLE });

      try {
        await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
        await store.ensureSchema();

        // Unknown script: get → undefined.
        expect(await store.get("s")).toBeUndefined();

        // Validation gate: an unvalidated submit onboards as draft, stays draft.
        const unvalidated = await store.dispatch("s", { type: "submit", validated: false });
        expect(unvalidated.status).toBe("draft");
        expect((await store.get("s"))?.status).toBe("draft");

        // Validated submit → pending.
        const pending = await store.dispatch("s", { type: "submit", validated: true });
        expect(pending.status).toBe("pending");

        // Approve → approved, approvedVersion stamped, jsonb decision round-trips.
        const approved = await store.dispatch("s", { type: "approve", reviewer: "rev-1" });
        expect(approved.status).toBe("approved");
        expect(approved.approvedVersion).toBe(1);
        expect(approved.decision).toEqual({ outcome: "approved", reviewer: "rev-1", version: 1 });
        const reloaded = await store.get("s");
        expect(reloaded?.decision).toEqual({ outcome: "approved", reviewer: "rev-1", version: 1 });

        // Reopen for edits → draft v2, but approvedVersion (1) stays deployable.
        const reopened = await store.dispatch("s", { type: "edit" });
        expect(reopened.status).toBe("draft");
        expect(reopened.version).toBe(2);
        expect(reopened.approvedVersion).toBe(1);
        expect(reopened.decision).toBeNull();

        // Resubmit v2 → pending, then reject → rejected; approvedVersion still 1.
        await store.dispatch("s", { type: "submit", validated: true });
        const rejected = await store.dispatch("s", {
          type: "reject",
          reviewer: "rev-2",
          reason: "needs work",
        });
        expect(rejected.status).toBe("rejected");
        expect(rejected.approvedVersion).toBe(1);
        expect(rejected.decision).toEqual({
          outcome: "rejected",
          reviewer: "rev-2",
          reason: "needs work",
          version: 2,
        });

        // A no-op (edit on… actually reject→draft is a real transition); assert a
        // genuine no-op: submitting an unvalidated draft after reopening.
        const reopened2 = await store.dispatch("s", { type: "edit" }); // rejected → draft v3
        expect(reopened2.version).toBe(3);
        const noop = await store.dispatch("s", { type: "edit" }); // draft → draft, no-op
        expect(noop.version).toBe(3);
        expect(noop.status).toBe("draft");

        // Onboard a second script so list has two rows.
        await store.dispatch("t", { type: "edit" });
        const all = await store.list();
        expect(all.map((r) => r.scriptId)).toEqual(["s", "t"]);

        // delete → true, then false.
        expect(await store.delete("s")).toBe(true);
        expect(await store.delete("s")).toBe(false);
        expect((await store.list()).map((r) => r.scriptId)).toEqual(["t"]);
      } finally {
        await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
        await pool.end();
      }
    },
    180_000,
  );
});
