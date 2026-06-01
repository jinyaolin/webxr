import type { Scene } from "../scene-schema/scene-schema.js";
import type {
  SceneVersion,
  SceneSummary,
  SceneStoreError,
  VersionMeta,
} from "../scene-repository/scene-repository.js";
import { assertSafeIdentifier } from "./queryable.js";
import type { Queryable } from "./queryable.js";

/**
 * PostgreSQL adapter for the scene repository — the I/O-bearing, persistent half
 * of the pure `scene-repository` brain (FR-S1 CRUD + versioning, FR-E1/FR-E5).
 *
 * The pure module is an in-memory, deterministic `SceneStore` value; the doc there
 * names its persistence target as "PostgreSQL JSONB per the tech table". This is
 * that adapter. Same seam discipline as `ws` / the z.ai client: it does real I/O,
 * pulls a DB driver, and therefore lives OUTSIDE the barrel (`src/index.ts` never
 * re-exports it). The database is injected as a {@link Queryable}, so all the
 * SQL-building + row-mapping logic is unit-testable with a fake (no Postgres), and
 * a single env-gated integration test exercises the real driver — exactly the
 * pattern the z.ai adapter uses (injected `fetch` + one live test).
 *
 * It faithfully preserves the two invariants the pure store guarantees:
 *   1. **History is append-only.** Each revision is its own row in a
 *      `(scene_id, version)` primary-keyed table; `create`/`save`/`rollback` only
 *      ever INSERT a new, higher version — existing rows are never updated or
 *      deleted (except `delete`, which drops a whole project). `rollback` re-INSERTs
 *      an old revision's *content* as a brand-new version tagged `restored_from`,
 *      so the audit trail (and any approval keyed to an earlier version) stays
 *      intact.
 *   2. **Stored content is a snapshot.** Content crosses the boundary as JSON
 *      (`JSON.stringify` on write into a `jsonb` column, parsed back into a fresh
 *      object on read), so a caller mutating what it passed in or got back can
 *      never reach a committed revision — the DB round-trip gives the snapshot
 *      property for free, mirroring the pure store's `structuredClone`.
 *
 * Failable operations return the same typed {@link SceneStoreError} the pure
 * module uses (`scene_exists` / `scene_not_found` / `version_not_found`), never an
 * exception as control flow.
 *
 * **Concurrency.** Each write computes its next version inside a single atomic
 * `INSERT … SELECT MAX(version)+1` statement, so under normal use a project's
 * versions stay gap-free and monotonic. Two *concurrent* writes to the **same**
 * `scene_id` under READ COMMITTED could read the same `MAX` and collide — the
 * `(scene_id, version)` primary key turns that into a unique-violation error on the
 * loser (which propagates so the caller can retry), never silent corruption.
 * Serialise per-`scene_id` writes (e.g. an advisory lock) if you expect contention.
 */

/** A row as selected from the versions table (jsonb already parsed by pg). */
type VersionRow = {
  version: number;
  scene: Scene;
  author: string | null;
  message: string | null;
  restored_from: number | null;
};

/** A summary row from the GROUP BY listing query. */
type SummaryRow = {
  scene_id: string;
  // MAX(version) comes back as a number; COUNT(*) is a bigint → string in pg.
  latest: number | string;
  version_count: number | string;
};

/** Result of a write that produces a new revision. */
export type PgWriteResult =
  | { ok: true; version: SceneVersion }
  | { ok: false; error: SceneStoreError };

/** Result of a delete (no content to return). */
export type PgDeleteResult = { ok: true } | { ok: false; error: SceneStoreError };

export interface PgSceneRepositoryOptions {
  /**
   * Table name (default `"scene_versions"`). Validated as a plain SQL identifier
   * before interpolation. Useful to point an integration test at a throwaway
   * table.
   */
  readonly table?: string;
}

/** Columns selected for a {@link SceneVersion} (stable order). */
const VERSION_COLS = "version, scene, author, message, restored_from";

/** Map a DB row to the brain's {@link SceneVersion}, omitting null optionals. */
function mapVersion(row: VersionRow): SceneVersion {
  const v: SceneVersion = { version: Number(row.version), scene: row.scene };
  if (row.author !== null) v.author = row.author;
  if (row.message !== null) v.message = row.message;
  if (row.restored_from !== null) v.restoredFrom = Number(row.restored_from);
  return v;
}

export class PgSceneRepository {
  private readonly q: Queryable;
  private readonly table: string;

  constructor(q: Queryable, options: PgSceneRepositoryOptions = {}) {
    this.q = q;
    this.table = assertSafeIdentifier(options.table ?? "scene_versions");
  }

  /** The `CREATE TABLE` DDL for this repository's table (idempotent). */
  schemaSQL(): string {
    return `CREATE TABLE IF NOT EXISTS ${this.table} (
  scene_id      text        NOT NULL,
  version       integer     NOT NULL,
  scene         jsonb       NOT NULL,
  author        text,
  message       text,
  restored_from integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scene_id, version)
)`;
  }

  /** Create the table if it does not exist (run once at startup / in tests). */
  async ensureSchema(): Promise<void> {
    await this.q.query(this.schemaSQL());
  }

  /**
   * Create a new project at version 1. Atomic: the INSERT only fires when no row
   * for `sceneId` exists yet, so a concurrent duplicate-create can't fork the
   * project. Empty RETURNING ⇒ the project already existed ⇒ `scene_exists`.
   */
  async create(sceneId: string, scene: Scene, meta?: VersionMeta): Promise<PgWriteResult> {
    const { rows } = await this.q.query<VersionRow>(
      `INSERT INTO ${this.table} (scene_id, version, scene, author, message)
       SELECT $1, 1, $2::jsonb, $3, $4
       WHERE NOT EXISTS (SELECT 1 FROM ${this.table} WHERE scene_id = $1)
       RETURNING ${VERSION_COLS}`,
      [sceneId, JSON.stringify(scene), meta?.author ?? null, meta?.message ?? null],
    );
    const row = rows[0];
    if (row === undefined) {
      return { ok: false, error: { code: "scene_exists", sceneId } };
    }
    return { ok: true, version: mapVersion(row) };
  }

  /**
   * Append a new revision (latest + 1) to an existing project. Atomic: the next
   * version is `MAX(version)+1` computed in the same statement, and the `HAVING
   * COUNT(*) > 0` makes it insert nothing when the project is absent. Empty
   * RETURNING ⇒ `scene_not_found`.
   */
  async save(sceneId: string, scene: Scene, meta?: VersionMeta): Promise<PgWriteResult> {
    const { rows } = await this.q.query<VersionRow>(
      `INSERT INTO ${this.table} (scene_id, version, scene, author, message)
       SELECT $1, COALESCE(MAX(version), 0) + 1, $2::jsonb, $3, $4
       FROM ${this.table} WHERE scene_id = $1
       HAVING COUNT(*) > 0
       RETURNING ${VERSION_COLS}`,
      [sceneId, JSON.stringify(scene), meta?.author ?? null, meta?.message ?? null],
    );
    const row = rows[0];
    if (row === undefined) {
      return { ok: false, error: { code: "scene_not_found", sceneId } };
    }
    return { ok: true, version: mapVersion(row) };
  }

  /**
   * Restore revision `toVersion`'s content as a new revision (latest + 1), tagged
   * `restored_from`. Non-destructive. The happy path is one atomic statement
   * (insert the source row's content under the next version); only on an empty
   * result does it probe to distinguish `scene_not_found` (no rows for the project)
   * from `version_not_found` (project exists but that revision doesn't).
   */
  async rollback(
    sceneId: string,
    toVersion: number,
    meta?: VersionMeta,
  ): Promise<PgWriteResult> {
    const { rows } = await this.q.query<VersionRow>(
      `INSERT INTO ${this.table} (scene_id, version, scene, author, message, restored_from)
       SELECT $1,
              (SELECT COALESCE(MAX(version), 0) + 1 FROM ${this.table} WHERE scene_id = $1),
              src.scene, $2, $3, $4
       FROM ${this.table} src
       WHERE src.scene_id = $1 AND src.version = $4
       RETURNING ${VERSION_COLS}`,
      [sceneId, meta?.author ?? null, meta?.message ?? null, toVersion],
    );
    const row = rows[0];
    if (row !== undefined) {
      return { ok: true, version: mapVersion(row) };
    }
    // Empty: either the project is absent or that revision is. Probe to tell apart.
    const probe = await this.q.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${this.table} WHERE scene_id = $1) AS exists`,
      [sceneId],
    );
    const projectExists = probe.rows[0]?.exists === true;
    return projectExists
      ? { ok: false, error: { code: "version_not_found", sceneId, version: toVersion } }
      : { ok: false, error: { code: "scene_not_found", sceneId } };
  }

  /** Remove a project and its whole history. Empty RETURNING ⇒ `scene_not_found`. */
  async delete(sceneId: string): Promise<PgDeleteResult> {
    const { rows } = await this.q.query<{ scene_id: string }>(
      `DELETE FROM ${this.table} WHERE scene_id = $1 RETURNING scene_id`,
      [sceneId],
    );
    if (rows.length === 0) {
      return { ok: false, error: { code: "scene_not_found", sceneId } };
    }
    return { ok: true };
  }

  /** The newest revision of a project, or `undefined` if it doesn't exist. */
  async latest(sceneId: string): Promise<SceneVersion | undefined> {
    const { rows } = await this.q.query<VersionRow>(
      `SELECT ${VERSION_COLS} FROM ${this.table}
       WHERE scene_id = $1 ORDER BY version DESC LIMIT 1`,
      [sceneId],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapVersion(row);
  }

  /** A specific revision, or `undefined` if the project/revision is absent. */
  async version(sceneId: string, version: number): Promise<SceneVersion | undefined> {
    const { rows } = await this.q.query<VersionRow>(
      `SELECT ${VERSION_COLS} FROM ${this.table} WHERE scene_id = $1 AND version = $2`,
      [sceneId, version],
    );
    const row = rows[0];
    return row === undefined ? undefined : mapVersion(row);
  }

  /**
   * A project's full revision history oldest-first, or `undefined` if the project
   * is absent (an empty history is impossible — v1 is created up front).
   */
  async history(sceneId: string): Promise<SceneVersion[] | undefined> {
    const { rows } = await this.q.query<VersionRow>(
      `SELECT ${VERSION_COLS} FROM ${this.table} WHERE scene_id = $1 ORDER BY version ASC`,
      [sceneId],
    );
    if (rows.length === 0) return undefined;
    return rows.map(mapVersion);
  }

  /** Summary of every project, sorted by id for a stable listing (FR-E1). */
  async list(): Promise<SceneSummary[]> {
    const { rows } = await this.q.query<SummaryRow>(
      `SELECT scene_id, MAX(version) AS latest, COUNT(*) AS version_count
       FROM ${this.table} GROUP BY scene_id ORDER BY scene_id ASC`,
    );
    return rows.map((r) => ({
      sceneId: r.scene_id,
      latest: Number(r.latest),
      versionCount: Number(r.version_count),
    }));
  }
}
