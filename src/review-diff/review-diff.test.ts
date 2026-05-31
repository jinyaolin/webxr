import { describe, it, expect } from "vitest";
import type { Scene, Entity } from "../scene-schema/scene-schema.js";
import {
  emptyStore,
  createScene,
  saveVersion,
  type SceneStore,
} from "../scene-repository/scene-repository.js";
import {
  initialReviewRecord,
  reduce as reduceReview,
  type ReviewRecord,
} from "../review/review-workflow.js";
import { reviewDiff } from "./review-diff.js";

/**
 * T1 unit tests for the review changeset. Everything is pure/deterministic — we
 * build a repository with the real scene-repository functions and review records
 * with the real review-workflow reducer, then assert the attached diff.
 */

const entity = (id: string, model = `${id}.glb`): Entity => ({
  id,
  model,
  transform: { position: [0, 0, 0] },
});

const scene = (sceneId: string, entities: Entity[] = [entity("door")]): Scene => ({
  version: 1,
  sceneId,
  entities,
});

function storeWith(...scenes: Array<[string, Scene]>): SceneStore {
  let store = emptyStore();
  for (const [id, s] of scenes) {
    const result = createScene(store, id, s);
    if (!result.ok) throw new Error(`fixture create failed: ${result.error.code}`);
    store = result.store;
  }
  return store;
}

/** Drive a record to draft → submit → approve (so version === approvedVersion). */
function approved(scriptId: string): ReviewRecord {
  let r = initialReviewRecord(scriptId);
  r = reduceReview(r, { type: "submit", validated: true });
  r = reduceReview(r, { type: "approve", reviewer: "rev" });
  return r;
}

describe("reviewDiff — baseline selection", () => {
  it("treats a never-approved pending revision as all-new (empty baseline)", () => {
    const store = storeWith(["s", scene("s", [entity("door"), entity("window")])]);
    const record = reduceReview(initialReviewRecord("s"), { type: "submit", validated: true });

    const result = reviewDiff(store, record);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.changeset.baseVersion).toBeNull();
    expect(result.changeset.headVersion).toBe(1);
    // Every entity reads as added; no spurious rename against the empty baseline.
    expect(result.changeset.diff.entities.added).toEqual(["door", "window"]);
    expect(result.changeset.diff.sceneId).toBeNull();
    expect(result.changeset.hasChanges).toBe(true);
  });

  it("diffs an approved-then-edited revision against the approved baseline", () => {
    // v1 = {door}; v2 = {door, window} (an edit that has NOT been re-approved).
    let store = storeWith(["s", scene("s", [entity("door")])]);
    const saved = saveVersion(store, "s", scene("s", [entity("door"), entity("window")]));
    if (!saved.ok) throw new Error("fixture save failed");
    store = saved.store;

    // approve v1, then reopen for edit → record.version=2, approvedVersion=1.
    let record = approved("s");
    record = reduceReview(record, { type: "edit" });
    expect(record).toMatchObject({ version: 2, approvedVersion: 1, status: "draft" });

    const result = reviewDiff(store, record);
    if (!result.ok) throw new Error("expected ok");
    expect(result.changeset.baseVersion).toBe(1);
    expect(result.changeset.headVersion).toBe(2);
    // Only the net change since the live (approved) revision: "window" was added.
    expect(result.changeset.diff.entities.added).toEqual(["window"]);
    expect(result.changeset.diff.entities.removed).toEqual([]);
    expect(result.changeset.diff.entities.changed).toEqual([]);
    expect(result.changeset.hasChanges).toBe(true);
  });

  it("reports no changes for a freshly approved revision (head === base)", () => {
    const store = storeWith(["s", scene("s")]);
    const result = reviewDiff(store, approved("s"));
    if (!result.ok) throw new Error("expected ok");
    expect(result.changeset.baseVersion).toBe(1);
    expect(result.changeset.headVersion).toBe(1);
    expect(result.changeset.hasChanges).toBe(false);
    expect(result.changeset.diff.entities).toEqual({ added: [], removed: [], changed: [] });
  });

  it("surfaces a per-entity field change against the approved baseline", () => {
    // v1 door uses door.glb; v2 swaps its model — a "changed" field, not add/remove.
    let store = storeWith(["s", scene("s", [entity("door", "door.glb")])]);
    const saved = saveVersion(store, "s", scene("s", [entity("door", "door-v2.glb")]));
    if (!saved.ok) throw new Error("fixture save failed");
    store = saved.store;

    let record = approved("s");
    record = reduceReview(record, { type: "edit" });

    const result = reviewDiff(store, record);
    if (!result.ok) throw new Error("expected ok");
    expect(result.changeset.diff.entities.changed).toEqual([{ id: "door", fields: ["model"] }]);
  });

  it("includes an added asset budget for an all-new scene", () => {
    const withBudget: Scene = { ...scene("s"), assetBudget: { maxTriangles: 1000 } };
    const store = storeWith(["s", withBudget]);
    const record = reduceReview(initialReviewRecord("s"), { type: "submit", validated: true });

    const result = reviewDiff(store, record);
    if (!result.ok) throw new Error("expected ok");
    expect(result.changeset.diff.assetBudget).toEqual({
      before: undefined,
      after: { maxTriangles: 1000 },
    });
  });
});

describe("reviewDiff — repository/record disagreement", () => {
  it("errors when the under-review version is absent from the repository", () => {
    const store = storeWith(["s", scene("s")]); // only v1 exists
    const record: ReviewRecord = {
      scriptId: "s",
      status: "pending",
      version: 3,
      approvedVersion: null,
      decision: null,
    };
    expect(reviewDiff(store, record)).toEqual({
      ok: false,
      error: { code: "head_version_missing", scriptId: "s", version: 3 },
    });
  });

  it("errors when the approved baseline version is absent from the repository", () => {
    // Repo has v1 and v2; the record's head (v2) is present but its approved
    // baseline (v5) is not — an out-of-sync record.
    let store = storeWith(["s", scene("s")]);
    const saved = saveVersion(store, "s", scene("s", [entity("door"), entity("window")]));
    if (!saved.ok) throw new Error("fixture save failed");
    store = saved.store;

    const record: ReviewRecord = {
      scriptId: "s",
      status: "draft",
      version: 2,
      approvedVersion: 5,
      decision: null,
    };
    expect(reviewDiff(store, record)).toEqual({
      ok: false,
      error: { code: "base_version_missing", scriptId: "s", version: 5 },
    });
  });

  it("errors head_version_missing for a project not in the repository at all", () => {
    const result = reviewDiff(emptyStore(), initialReviewRecord("ghost"));
    expect(result).toEqual({
      ok: false,
      error: { code: "head_version_missing", scriptId: "ghost", version: 1 },
    });
  });
});
