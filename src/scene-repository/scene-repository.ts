import type { Scene } from "../scene-schema/scene-schema.js";

/**
 * Scene repository — the headless brain behind "backend CRUD + versioning"
 * (FR-S1 CRUD API + version storage, FR-E1 create/open/save/list, FR-E5 history
 * + diff + rollback). A scene project is a Layer 1 script that evolves over time;
 * this module keeps an append-only history of its revisions so the editor can
 * list projects, open any past version, compare two with `scene-diff`, and roll a
 * project back without ever destroying what came before.
 *
 * Same seam philosophy as the rest of the codebase (pure brain + thin transport):
 * the store is an in-memory, deterministic, clock-free value — the §5.2 T1 tier —
 * so every CRUD/versioning rule is unit-testable with no database. Real
 * persistence (PostgreSQL JSONB per the tech table) is a later adapter that
 * *consumes* these pure functions; nothing here touches I/O.
 *
 * Two invariants make this more than a `Map`:
 *   1. **History is append-only.** Every `createScene` / `saveVersion` / `rollback`
 *      appends a new, higher revision; existing revisions are never mutated or
 *      dropped. A `rollback` restores old *content* as a brand-new revision
 *      (tagged `restoredFrom`), so the audit trail — and any approval already
 *      granted to an earlier revision (see `review-workflow`) — stays intact.
 *   2. **Stored content is a snapshot.** Scenes are deep-cloned on write, so a
 *      caller that keeps editing the object it passed in cannot retroactively
 *      mutate a committed revision.
 *
 * Pairs with `scene-diff` (diff any two retrieved versions), `review-workflow`
 * (the approval gate keys on these per-scene version numbers), and the client's
 * `SceneCatalog` (the deployable id → content map a repository feeds).
 */

/** Caller-supplied provenance for a saved revision (all optional). */
export interface VersionMeta {
  /** Who saved this revision — a user or AI id, when known. */
  author?: string;
  /** A short note / commit message describing the change. */
  message?: string;
}

/** One immutable revision of a scene project. */
export interface SceneVersion {
  /** Per-project monotonic revision number, starting at 1. */
  version: number;
  /** A defensive deep-clone of the Layer 1 content as of this revision. */
  scene: Scene;
  /** Author supplied at save, if any. */
  author?: string;
  /** Note supplied at save, if any. */
  message?: string;
  /** Source revision when this one was produced by {@link rollback}. */
  restoredFrom?: number;
}

/** All revisions of one scene project, oldest-first (never empty). */
export interface SceneHistory {
  sceneId: string;
  versions: SceneVersion[];
}

/** The whole repository: scene projects keyed by logical id. */
export interface SceneStore {
  scenes: Record<string, SceneHistory>;
}

/** A summary row for listing scene projects (FR-E1). */
export interface SceneSummary {
  sceneId: string;
  /** The newest revision number. */
  latest: number;
  /** How many revisions are retained. */
  versionCount: number;
}

export type SceneStoreError =
  | { code: "scene_exists"; sceneId: string }
  | { code: "scene_not_found"; sceneId: string }
  | { code: "version_not_found"; sceneId: string; version: number };

export type SceneStoreResult =
  | { ok: true; store: SceneStore }
  | { ok: false; error: SceneStoreError };

/** An empty repository. */
export function emptyStore(): SceneStore {
  return { scenes: {} };
}

/** The last (newest) revision of a non-empty history. */
function latestOf(history: SceneHistory): SceneVersion {
  // Histories are created with v1 and only ever appended to, so never empty.
  return history.versions[history.versions.length - 1]!;
}

/**
 * Return a read-safe copy of a revision: metadata is shallow-copied and the scene
 * is deep-cloned, so a caller that mutates what it gets back cannot reach into the
 * stored (committed) revision. Mirrors the write-side snapshot in `makeVersion` —
 * reads and writes are symmetric, so invariant #2 ("stored content is a snapshot")
 * holds on *both* sides of the boundary: without this, `getLatest`/`getVersion`/
 * `getHistory` hand out live aliases and a caller editing the returned `scene`
 * silently rewrites history (and any approval already keyed to that revision).
 */
function cloneVersion(v: SceneVersion): SceneVersion {
  return { ...v, scene: structuredClone(v.scene) };
}

/** Build a snapshot revision, conditionally attaching optional provenance. */
function makeVersion(
  version: number,
  scene: Scene,
  meta: VersionMeta | undefined,
  restoredFrom?: number,
): SceneVersion {
  const v: SceneVersion = { version, scene: structuredClone(scene) };
  if (meta?.author !== undefined) v.author = meta.author;
  if (meta?.message !== undefined) v.message = meta.message;
  if (restoredFrom !== undefined) v.restoredFrom = restoredFrom;
  return v;
}

/** Replace one project's history, returning a new store. */
function withHistory(store: SceneStore, history: SceneHistory): SceneStore {
  return { scenes: { ...store.scenes, [history.sceneId]: history } };
}

/**
 * Create a new scene project at revision 1. Fails with `scene_exists` if the id
 * is already taken — creating is distinct from saving so a typo can't silently
 * fork over an existing project.
 */
export function createScene(
  store: SceneStore,
  sceneId: string,
  scene: Scene,
  meta?: VersionMeta,
): SceneStoreResult {
  if (store.scenes[sceneId] !== undefined) {
    return { ok: false, error: { code: "scene_exists", sceneId } };
  }
  const history: SceneHistory = { sceneId, versions: [makeVersion(1, scene, meta)] };
  return { ok: true, store: withHistory(store, history) };
}

/**
 * Append a new revision to an existing project (latest + 1). Fails with
 * `scene_not_found` if the project doesn't exist — use {@link createScene} first.
 */
export function saveVersion(
  store: SceneStore,
  sceneId: string,
  scene: Scene,
  meta?: VersionMeta,
): SceneStoreResult {
  const history = store.scenes[sceneId];
  if (history === undefined) {
    return { ok: false, error: { code: "scene_not_found", sceneId } };
  }
  const next = latestOf(history).version + 1;
  const updated: SceneHistory = {
    sceneId,
    versions: [...history.versions, makeVersion(next, scene, meta)],
  };
  return { ok: true, store: withHistory(store, updated) };
}

/**
 * Restore an old revision's content as a new revision (latest + 1), tagged with
 * `restoredFrom`. Non-destructive: the source revision and everything after it
 * remain in history. Fails with `scene_not_found` / `version_not_found`.
 */
export function rollback(
  store: SceneStore,
  sceneId: string,
  toVersion: number,
  meta?: VersionMeta,
): SceneStoreResult {
  const history = store.scenes[sceneId];
  if (history === undefined) {
    return { ok: false, error: { code: "scene_not_found", sceneId } };
  }
  const source = history.versions.find((v) => v.version === toVersion);
  if (source === undefined) {
    return { ok: false, error: { code: "version_not_found", sceneId, version: toVersion } };
  }
  const next = latestOf(history).version + 1;
  const restored = makeVersion(next, source.scene, meta, toVersion);
  const updated: SceneHistory = { sceneId, versions: [...history.versions, restored] };
  return { ok: true, store: withHistory(store, updated) };
}

/** Remove a scene project and its whole history. Fails if it doesn't exist. */
export function deleteScene(store: SceneStore, sceneId: string): SceneStoreResult {
  if (store.scenes[sceneId] === undefined) {
    return { ok: false, error: { code: "scene_not_found", sceneId } };
  }
  const scenes = { ...store.scenes };
  delete scenes[sceneId];
  return { ok: true, store: { scenes } };
}

/**
 * The newest revision of a project, or `undefined` if it doesn't exist. Returns a
 * read-safe clone (see {@link cloneVersion}), so callers can't mutate the store.
 */
export function getLatest(store: SceneStore, sceneId: string): SceneVersion | undefined {
  const history = store.scenes[sceneId];
  return history === undefined ? undefined : cloneVersion(latestOf(history));
}

/** A specific revision of a project (read-safe clone), or `undefined` if absent. */
export function getVersion(
  store: SceneStore,
  sceneId: string,
  version: number,
): SceneVersion | undefined {
  const history = store.scenes[sceneId];
  if (history === undefined) return undefined;
  const found = history.versions.find((v) => v.version === version);
  return found === undefined ? undefined : cloneVersion(found);
}

/**
 * A project's full revision history, or `undefined` if absent (FR-E5). Each
 * revision is a read-safe clone, so neither the array nor any scene in it aliases
 * the store.
 */
export function getHistory(store: SceneStore, sceneId: string): SceneVersion[] | undefined {
  const history = store.scenes[sceneId];
  return history === undefined ? undefined : history.versions.map(cloneVersion);
}

/** Summary of every project, sorted by id for a stable listing (FR-E1). */
export function listScenes(store: SceneStore): SceneSummary[] {
  return Object.values(store.scenes)
    .map((h) => ({ sceneId: h.sceneId, latest: latestOf(h).version, versionCount: h.versions.length }))
    .sort((a, b) => (a.sceneId < b.sceneId ? -1 : a.sceneId > b.sceneId ? 1 : 0));
}

/**
 * Stateful façade over the pure functions for ergonomic server use — holds the
 * current store and swaps it in on each successful mutation. Reads delegate
 * straight through. Mirrors `ReviewWorkflow` / `RoomSession`'s style.
 */
export class SceneRepository {
  private store: SceneStore;

  constructor(store: SceneStore = emptyStore()) {
    this.store = store;
  }

  get state(): SceneStore {
    return this.store;
  }

  create(sceneId: string, scene: Scene, meta?: VersionMeta): SceneStoreResult {
    const result = createScene(this.store, sceneId, scene, meta);
    if (result.ok) this.store = result.store;
    return result;
  }

  save(sceneId: string, scene: Scene, meta?: VersionMeta): SceneStoreResult {
    const result = saveVersion(this.store, sceneId, scene, meta);
    if (result.ok) this.store = result.store;
    return result;
  }

  rollback(sceneId: string, toVersion: number, meta?: VersionMeta): SceneStoreResult {
    const result = rollback(this.store, sceneId, toVersion, meta);
    if (result.ok) this.store = result.store;
    return result;
  }

  delete(sceneId: string): SceneStoreResult {
    const result = deleteScene(this.store, sceneId);
    if (result.ok) this.store = result.store;
    return result;
  }

  latest(sceneId: string): SceneVersion | undefined {
    return getLatest(this.store, sceneId);
  }

  version(sceneId: string, version: number): SceneVersion | undefined {
    return getVersion(this.store, sceneId, version);
  }

  history(sceneId: string): SceneVersion[] | undefined {
    return getHistory(this.store, sceneId);
  }

  list(): SceneSummary[] {
    return listScenes(this.store);
  }
}
