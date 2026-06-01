import { describe, it, expect } from "vitest";
import { PgSceneRepository } from "./pg-scene-repository.js";
import type { Queryable } from "./queryable.js";
import type { Scene, Entity, Vec3 } from "../scene-schema/scene-schema.js";

/**
 * Headless tests for the PostgreSQL scene-repository adapter. The database is
 * injected as a fake {@link Queryable}, so we exercise the SQL-building, parameter
 * binding, row→{@link import("../scene-repository/scene-repository.js").SceneVersion}
 * mapping, and typed-Result logic with NO Postgres — exactly the seam discipline
 * the z.ai client uses (injected `fetch`). The real driver is exercised by the
 * env-gated live test at the bottom, which `npm run verify` never runs.
 */

function entity(id: string, overrides: Partial<Entity> = {}): Entity {
  return {
    id,
    model: `${id}.glb`,
    transform: { position: [0, 0, 0] as Vec3 },
    ...overrides,
  };
}

function scene(sceneId: string, entities: Entity[] = []): Scene {
  return { version: 1, sceneId, entities };
}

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

describe("PgSceneRepository — constructor + schema", () => {
  it("defaults to the scene_versions table and emits idempotent DDL", async () => {
    const q = new FakeQueryable();
    const repo = new PgSceneRepository(q);
    expect(repo.schemaSQL()).toContain("CREATE TABLE IF NOT EXISTS scene_versions");
    expect(repo.schemaSQL()).toContain("PRIMARY KEY (scene_id, version)");
    expect(repo.schemaSQL()).toContain("scene         jsonb");
    await repo.ensureSchema();
    expect(q.last().text).toContain("CREATE TABLE IF NOT EXISTS scene_versions");
  });

  it("honours a custom (safe) table name", () => {
    const repo = new PgSceneRepository(new FakeQueryable(), { table: "my_scenes" });
    expect(repo.schemaSQL()).toContain("CREATE TABLE IF NOT EXISTS my_scenes");
  });

  it("rejects an unsafe table name (SQL-identifier guard)", () => {
    expect(() => new PgSceneRepository(new FakeQueryable(), { table: "scenes; DROP TABLE x" }))
      .toThrow(/unsafe SQL identifier/);
    expect(() => new PgSceneRepository(new FakeQueryable(), { table: "a b" })).toThrow();
  });
});

describe("PgSceneRepository — create", () => {
  it("inserts version 1 and maps the returned row to a SceneVersion", async () => {
    const q = new FakeQueryable().push([
      { version: 1, scene: scene("s", [entity("a")]), author: null, message: null, restored_from: null },
    ]);
    const repo = new PgSceneRepository(q);

    const result = await repo.create("s", scene("s", [entity("a")]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version.version).toBe(1);
    expect(result.version.scene.entities[0]?.id).toBe("a");
    // Optional provenance columns were null → omitted entirely (exactOptional).
    expect(result.version).not.toHaveProperty("author");
    expect(result.version).not.toHaveProperty("message");
    expect(result.version).not.toHaveProperty("restoredFrom");

    const call = q.last();
    expect(call.text).toContain("INSERT INTO scene_versions");
    expect(call.text).toContain("WHERE NOT EXISTS");
    // Scene crosses the boundary as a JSON string, decoupled from the object.
    expect(call.params).toEqual(["s", JSON.stringify(scene("s", [entity("a")])), null, null]);
  });

  it("passes author/message provenance through as parameters", async () => {
    const q = new FakeQueryable().push([
      { version: 1, scene: scene("s"), author: "ai-1", message: "initial", restored_from: null },
    ]);
    const repo = new PgSceneRepository(q);

    const result = await repo.create("s", scene("s"), { author: "ai-1", message: "initial" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version.author).toBe("ai-1");
    expect(result.version.message).toBe("initial");
    expect(q.last().params).toEqual(["s", JSON.stringify(scene("s")), "ai-1", "initial"]);
  });

  it("returns scene_exists when the insert affected no rows", async () => {
    const q = new FakeQueryable(); // no rows queued → empty RETURNING
    const repo = new PgSceneRepository(q);

    const result = await repo.create("s", scene("s"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "scene_exists", sceneId: "s" });
  });
});

describe("PgSceneRepository — save", () => {
  it("appends the next revision and maps the row", async () => {
    const q = new FakeQueryable().push([
      { version: 2, scene: scene("s", [entity("b")]), author: null, message: null, restored_from: null },
    ]);
    const repo = new PgSceneRepository(q);

    const result = await repo.save("s", scene("s", [entity("b")]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version.version).toBe(2);
    const call = q.last();
    expect(call.text).toContain("COALESCE(MAX(version), 0) + 1");
    expect(call.text).toContain("HAVING COUNT(*) > 0");
    expect(call.params).toEqual(["s", JSON.stringify(scene("s", [entity("b")])), null, null]);
  });

  it("returns scene_not_found when the project is absent", async () => {
    const repo = new PgSceneRepository(new FakeQueryable());
    const result = await repo.save("ghost", scene("ghost"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "scene_not_found", sceneId: "ghost" });
  });
});

describe("PgSceneRepository — rollback", () => {
  it("restores a revision's content as a new version tagged restoredFrom (one query)", async () => {
    const q = new FakeQueryable().push([
      { version: 4, scene: scene("s", [entity("a")]), author: "u", message: "revert", restored_from: 2 },
    ]);
    const repo = new PgSceneRepository(q);

    const result = await repo.rollback("s", 2, { author: "u", message: "revert" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version.version).toBe(4);
    expect(result.version.restoredFrom).toBe(2);
    // Happy path is a single statement (no probe).
    expect(q.calls).toHaveLength(1);
    const call = q.last();
    expect(call.text).toContain("restored_from");
    expect(call.params).toEqual(["s", "u", "revert", 2]);
  });

  it("probes and returns version_not_found when the project exists but the revision doesn't", async () => {
    const q = new FakeQueryable()
      .push([]) // rollback insert: empty
      .push([{ exists: true }]); // probe: project exists
    const repo = new PgSceneRepository(q);

    const result = await repo.rollback("s", 99);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "version_not_found", sceneId: "s", version: 99 });
    expect(q.calls).toHaveLength(2);
    expect(q.calls[1]!.text).toContain("EXISTS");
  });

  it("probes and returns scene_not_found when the project is absent", async () => {
    const q = new FakeQueryable()
      .push([]) // rollback insert: empty
      .push([{ exists: false }]); // probe: no project
    const repo = new PgSceneRepository(q);

    const result = await repo.rollback("ghost", 1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "scene_not_found", sceneId: "ghost" });
    expect(q.calls).toHaveLength(2);
  });
});

describe("PgSceneRepository — delete", () => {
  it("returns ok when a row was deleted", async () => {
    const q = new FakeQueryable().push([{ scene_id: "s" }]);
    const repo = new PgSceneRepository(q);
    const result = await repo.delete("s");
    expect(result.ok).toBe(true);
    expect(q.last().text).toContain("DELETE FROM scene_versions");
    expect(q.last().params).toEqual(["s"]);
  });

  it("returns scene_not_found when nothing was deleted", async () => {
    const repo = new PgSceneRepository(new FakeQueryable());
    const result = await repo.delete("ghost");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ code: "scene_not_found", sceneId: "ghost" });
  });
});

describe("PgSceneRepository — reads", () => {
  it("latest maps the newest row, or undefined when absent", async () => {
    const q = new FakeQueryable().push([
      { version: 3, scene: scene("s"), author: null, message: null, restored_from: null },
    ]);
    const repo = new PgSceneRepository(q);

    const v = await repo.latest("s");
    expect(v?.version).toBe(3);
    expect(q.last().text).toContain("ORDER BY version DESC LIMIT 1");

    const repo2 = new PgSceneRepository(new FakeQueryable());
    expect(await repo2.latest("ghost")).toBeUndefined();
  });

  it("version binds (sceneId, version) and maps the row", async () => {
    const q = new FakeQueryable().push([
      { version: 2, scene: scene("s"), author: null, message: null, restored_from: null },
    ]);
    const repo = new PgSceneRepository(q);

    const v = await repo.version("s", 2);
    expect(v?.version).toBe(2);
    expect(q.last().text).toContain("WHERE scene_id = $1 AND version = $2");
    expect(q.last().params).toEqual(["s", 2]);

    const repo2 = new PgSceneRepository(new FakeQueryable());
    expect(await repo2.version("s", 99)).toBeUndefined();
  });

  it("history maps all rows oldest-first, or undefined when the project is absent", async () => {
    const q = new FakeQueryable().push([
      { version: 1, scene: scene("s"), author: null, message: null, restored_from: null },
      { version: 2, scene: scene("s"), author: null, message: null, restored_from: 1 },
    ]);
    const repo = new PgSceneRepository(q);

    const h = await repo.history("s");
    expect(h?.map((v) => v.version)).toEqual([1, 2]);
    expect(h?.[1]?.restoredFrom).toBe(1);
    expect(q.last().text).toContain("ORDER BY version ASC");

    const repo2 = new PgSceneRepository(new FakeQueryable());
    expect(await repo2.history("ghost")).toBeUndefined();
  });

  it("list coerces the bigint count string to a number and keeps DB order", async () => {
    // pg returns COUNT(*) (a bigint) as a STRING; MAX(version) as a number.
    const q = new FakeQueryable().push([
      { scene_id: "a", latest: 2, version_count: "2" },
      { scene_id: "b", latest: 5, version_count: "5" },
    ]);
    const repo = new PgSceneRepository(q);

    const summaries = await repo.list();
    expect(summaries).toEqual([
      { sceneId: "a", latest: 2, versionCount: 2 },
      { sceneId: "b", latest: 5, versionCount: 5 },
    ]);
    expect(typeof summaries[0]!.versionCount).toBe("number");
    expect(q.last().text).toContain("GROUP BY scene_id ORDER BY scene_id");
  });
});

describe("PgSceneRepository — row mapping coerces numeric strings", () => {
  it("Number()s version + restored_from even if the driver hands back strings", async () => {
    const q = new FakeQueryable().push([
      { version: "7", scene: scene("s"), author: null, message: null, restored_from: "3" },
    ]);
    const repo = new PgSceneRepository(q);
    const v = await repo.latest("s");
    expect(v?.version).toBe(7);
    expect(v?.restoredFrom).toBe(3);
  });
});

/**
 * LIVE integration test against a real PostgreSQL. Skipped unless DATABASE_URL is
 * set, so `npm run verify` never touches a database. Run manually with:
 *   DATABASE_URL='postgres://…' npx vitest run src/db/pg-scene-repository.test.ts
 *
 * Uses a throwaway table (`pg_scene_repo_livetest`), dropped before and after, and
 * exercises the append-only / snapshot / rollback / typed-error invariants against
 * the real driver — the half headless tests can't reach.
 */
describe("PgSceneRepository — LIVE (env-gated, skipped in verify)", () => {
  const TABLE = "pg_scene_repo_livetest";

  it.skipIf(!process.env["DATABASE_URL"])(
    "round-trips create/save/rollback/read/delete against real Postgres",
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
      const repo = new PgSceneRepository(q, { table: TABLE });

      try {
        await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
        await repo.ensureSchema();

        // create at v1
        const created = await repo.create("s", scene("s", [entity("a")]), { author: "ai" });
        expect(created.ok).toBe(true);

        // snapshot: mutating the original after create must not reach the store
        const original = scene("s", [entity("a")]);
        await repo.create("snap", original);
        original.entities.push(entity("late"));
        const snap = await repo.latest("snap");
        expect(snap?.scene.entities).toHaveLength(1);

        // duplicate create → scene_exists
        const dup = await repo.create("s", scene("s"));
        expect(dup.ok).toBe(false);
        if (!dup.ok) expect(dup.error.code).toBe("scene_exists");

        // save → v2 (append-only)
        const saved = await repo.save("s", scene("s", [entity("b")]), { message: "edit" });
        expect(saved.ok).toBe(true);
        if (saved.ok) expect(saved.version.version).toBe(2);

        // save on a missing project → scene_not_found
        const missing = await repo.save("ghost", scene("ghost"));
        expect(missing.ok).toBe(false);
        if (!missing.ok) expect(missing.error.code).toBe("scene_not_found");

        // rollback to v1 → v3 tagged restoredFrom
        const rolled = await repo.rollback("s", 1, { author: "u" });
        expect(rolled.ok).toBe(true);
        if (rolled.ok) {
          expect(rolled.version.version).toBe(3);
          expect(rolled.version.restoredFrom).toBe(1);
          expect(rolled.version.scene.entities[0]?.id).toBe("a"); // v1 content restored
        }

        // rollback to a non-existent revision → version_not_found
        const badVer = await repo.rollback("s", 99);
        expect(badVer.ok).toBe(false);
        if (!badVer.ok) expect(badVer.error.code).toBe("version_not_found");

        // rollback on a missing project → scene_not_found
        const badProj = await repo.rollback("ghost", 1);
        expect(badProj.ok).toBe(false);
        if (!badProj.ok) expect(badProj.error.code).toBe("scene_not_found");

        // history is append-only: v1, v2, v3
        const history = await repo.history("s");
        expect(history?.map((v) => v.version)).toEqual([1, 2, 3]);

        // version + latest
        expect((await repo.version("s", 2))?.scene.entities[0]?.id).toBe("b");
        expect((await repo.latest("s"))?.version).toBe(3);

        // list summarises both projects, count coerced to number
        const list = await repo.list();
        const sRow = list.find((r) => r.sceneId === "s");
        expect(sRow).toEqual({ sceneId: "s", latest: 3, versionCount: 3 });
        expect(typeof sRow!.versionCount).toBe("number");

        // delete → ok, then scene_not_found
        expect((await repo.delete("s")).ok).toBe(true);
        const delAgain = await repo.delete("s");
        expect(delAgain.ok).toBe(false);
        if (!delAgain.ok) expect(delAgain.error.code).toBe("scene_not_found");
      } finally {
        await pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
        await pool.end();
      }
    },
    180_000,
  );
});
