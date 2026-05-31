import type { Scene, Entity, AssetBudget } from "../scene-schema/scene-schema.js";

/**
 * Scene version diff (FR-E5, spec §3.1 後台 CRUD + 版本化, verified headlessly per §5.2 tier T1).
 *
 * Compares two revisions of the same Layer 1 scene and reports what changed at a
 * granularity useful for two callers:
 *   - The **review stage** (FR-R*): a reviewer approving an edited script wants to
 *     see exactly which entities/fields moved, not re-read the whole JSON.
 *   - **Version rollback** (FR-E5): the editor surfaces a diff before reverting.
 *
 * Pure: (before, after) -> structured diff, no I/O. Entities are matched by `id`
 * (not array position), so reordering the entity list is NOT a change — only
 * adds, removes, and per-field edits are. Field comparison is deep-equality on
 * the parsed JSON value, so it ignores key order and whitespace.
 */

/** A single scalar/struct field that differs between revisions. */
export interface FieldChange<T> {
  before: T;
  after: T;
}

/** Which fields of a surviving entity changed, in a stable order. */
export type EntityField = "model" | "transform" | "triggers";

export interface EntityChange {
  id: string;
  fields: EntityField[];
}

export interface SceneDiff {
  /** Non-null when the scene was renamed (sceneId changed). */
  sceneId: FieldChange<string> | null;
  /** Non-null when the per-scene asset budget was added, removed, or edited. */
  assetBudget: FieldChange<AssetBudget | undefined> | null;
  entities: {
    /** Ids present in `after` but not `before`. */
    added: string[];
    /** Ids present in `before` but not `after`. */
    removed: string[];
    /** Ids present in both whose fields differ. */
    changed: EntityChange[];
  };
}

/** Structural deep equality over parsed-JSON values (no clock/I/O, no class instances). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;

  const aArray = Array.isArray(a);
  const bArray = Array.isArray(b);
  if (aArray !== bArray) return false;

  if (aArray && bArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!deepEqual(aObj[key], bObj[key])) return false;
  }
  return true;
}

/** The entity fields that differ, in a stable display order. */
function changedFields(before: Entity, after: Entity): EntityField[] {
  const fields: EntityField[] = [];
  if (before.model !== after.model) fields.push("model");
  if (!deepEqual(before.transform, after.transform)) fields.push("transform");
  if (!deepEqual(before.triggers, after.triggers)) fields.push("triggers");
  return fields;
}

export function diffScenes(before: Scene, after: Scene): SceneDiff {
  const sceneId =
    before.sceneId === after.sceneId
      ? null
      : { before: before.sceneId, after: after.sceneId };

  const assetBudget = deepEqual(before.assetBudget, after.assetBudget)
    ? null
    : { before: before.assetBudget, after: after.assetBudget };

  const beforeById = new Map(before.entities.map((e) => [e.id, e]));
  const afterById = new Map(after.entities.map((e) => [e.id, e]));

  const added: string[] = [];
  const removed: string[] = [];
  const changed: EntityChange[] = [];

  for (const e of after.entities) {
    if (!beforeById.has(e.id)) added.push(e.id);
  }
  for (const e of before.entities) {
    const next = afterById.get(e.id);
    if (next === undefined) {
      removed.push(e.id);
      continue;
    }
    const fields = changedFields(e, next);
    if (fields.length > 0) changed.push({ id: e.id, fields });
  }

  return { sceneId, assetBudget, entities: { added, removed, changed } };
}

/** True iff the diff records any change at all (useful as a "dirty" check). */
export function hasChanges(diff: SceneDiff): boolean {
  return (
    diff.sceneId !== null ||
    diff.assetBudget !== null ||
    diff.entities.added.length > 0 ||
    diff.entities.removed.length > 0 ||
    diff.entities.changed.length > 0
  );
}
