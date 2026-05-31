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
import {
  resolveDeployable,
  buildDeployCatalog,
  PublishRegistry,
  type ReviewMap,
} from "./publish-registry.js";

/**
 * T1 unit tests for the deploy gate. Everything is pure/deterministic — we build
 * a repository with the real scene-repository functions and review records with
 * the real review-workflow reducer, then assert the gate's verdict.
 */

const entity = (id: string): Entity => ({
  id,
  model: `${id}.glb`,
  transform: { position: [0, 0, 0] },
});

const scene = (sceneId: string, entities: Entity[] = [entity("door")]): Scene => ({
  version: 1,
  sceneId,
  entities,
});

/** Drive a review record from draft → approved (the happy path) for a version. */
function approvedRecord(scriptId: string, version: number): ReviewRecord {
  let record = initialReviewRecord(scriptId);
  // Walk the record up to `version` (each reopen bumps the revision).
  while (record.version < version) {
    record = reduceReview(record, { type: "submit", validated: true });
    record = reduceReview(record, { type: "approve", reviewer: "rev" });
    record = reduceReview(record, { type: "edit" });
  }
  record = reduceReview(record, { type: "submit", validated: true });
  record = reduceReview(record, { type: "approve", reviewer: "rev" });
  return record;
}

function storeWith(...scenes: Array<[string, Scene]>): SceneStore {
  let store = emptyStore();
  for (const [id, s] of scenes) {
    const result = createScene(store, id, s);
    if (!result.ok) throw new Error(`fixture create failed: ${result.error.code}`);
    store = result.store;
  }
  return store;
}

describe("resolveDeployable — block reasons", () => {
  it("blocks not_found for a project absent from the repository", () => {
    const result = resolveDeployable(emptyStore(), {}, "ghost");
    expect(result).toEqual({ ok: false, projectId: "ghost", block: { reason: "not_found" } });
  });

  it("blocks no_review for a project that never entered review", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const result = resolveDeployable(store, {}, "room-1");
    expect(result).toEqual({ ok: false, projectId: "room-1", block: { reason: "no_review" } });
  });

  it("blocks not_approved while the review is still a draft", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const reviews: ReviewMap = { "room-1": initialReviewRecord("room-1") };
    const result = resolveDeployable(store, reviews, "room-1");
    expect(result).toEqual({ ok: false, projectId: "room-1", block: { reason: "not_approved" } });
  });

  it("blocks not_approved for a rejected revision (approval never granted)", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    let record = initialReviewRecord("room-1");
    record = reduceReview(record, { type: "submit", validated: true });
    record = reduceReview(record, { type: "reject", reviewer: "rev", reason: "nope" });
    const result = resolveDeployable(store, { "room-1": record }, "room-1");
    expect(result).toMatchObject({ ok: false, block: { reason: "not_approved" } });
  });

  it("blocks approved_version_missing when approval points past the stored history", () => {
    const store = storeWith(["room-1", scene("room-1")]); // only v1 exists
    // A review record whose approved version (5) the repository doesn't have.
    const record: ReviewRecord = {
      scriptId: "room-1",
      status: "approved",
      version: 5,
      approvedVersion: 5,
      decision: { outcome: "approved", reviewer: "rev", version: 5 },
    };
    const result = resolveDeployable(store, { "room-1": record }, "room-1");
    expect(result).toEqual({
      ok: false,
      projectId: "room-1",
      block: { reason: "approved_version_missing", version: 5 },
    });
  });

  it("blocks invalid when the approved content fails the final validation gate", () => {
    // Structurally a valid Scene (TS-typed) but semantically broken: duplicate ids.
    const broken = scene("room-1", [entity("dup"), entity("dup")]);
    const store = storeWith(["room-1", broken]);
    const result = resolveDeployable(store, { "room-1": approvedRecord("room-1", 1) }, "room-1");
    expect(result).toMatchObject({
      ok: false,
      projectId: "room-1",
      block: { reason: "invalid", version: 1 },
    });
    if (result.ok || result.block.reason !== "invalid") throw new Error("expected invalid block");
    expect(result.block.issues[0]).toMatchObject({ code: "duplicate_entity_id" });
  });
});

describe("resolveDeployable — approved content", () => {
  it("resolves the approved revision's content and version", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const result = resolveDeployable(store, { "room-1": approvedRecord("room-1", 1) }, "room-1");
    expect(result).toEqual({
      ok: true,
      projectId: "room-1",
      version: 1,
      scene: scene("room-1"),
    });
  });

  it("deploys the APPROVED version, not a newer post-approval edit", () => {
    // v1 (approved content) then v2 (an edit that was never re-approved).
    let store = storeWith(["room-1", scene("room-1", [entity("door")])]);
    const saved = saveVersion(store, "room-1", scene("room-1", [entity("door2")]));
    if (!saved.ok) throw new Error("fixture save failed");
    store = saved.store;

    // Approval still points at v1 (the record was approved before the edit).
    const result = resolveDeployable(store, { "room-1": approvedRecord("room-1", 1) }, "room-1");
    expect(result).toMatchObject({ ok: true, version: 1 });
    if (!result.ok) throw new Error("expected ok");
    // The OLD approved content, never the edited latest.
    expect(result.scene.entities.map((e) => e.id)).toEqual(["door"]);
  });

  it("hands out a fresh validated copy, not an alias of the stored revision", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const a = resolveDeployable(store, { "room-1": approvedRecord("room-1", 1) }, "room-1");
    const b = resolveDeployable(store, { "room-1": approvedRecord("room-1", 1) }, "room-1");
    if (!a.ok || !b.ok) throw new Error("expected ok");
    expect(a.scene).toEqual(b.scene);
    expect(a.scene).not.toBe(b.scene); // re-parsed each time, so no shared mutable state
  });
});

describe("buildDeployCatalog", () => {
  it("includes only approved+valid projects and audits the rest, in id order", () => {
    const store = storeWith(
      ["b-approved", scene("b-approved")],
      ["a-draft", scene("a-draft")],
      ["c-pending", scene("c-pending")],
    );
    const reviews: ReviewMap = {
      "b-approved": approvedRecord("b-approved", 1),
      "a-draft": initialReviewRecord("a-draft"),
      "c-pending": reduceReview(initialReviewRecord("c-pending"), {
        type: "submit",
        validated: true,
      }),
    };

    const { catalog, excluded } = buildDeployCatalog(store, reviews);

    expect(Object.keys(catalog)).toEqual(["b-approved"]);
    expect(catalog["b-approved"]).toEqual(scene("b-approved"));
    // Excluded is iterated in sorted project-id order.
    expect(excluded).toEqual([
      { projectId: "a-draft", block: { reason: "not_approved" } },
      { projectId: "c-pending", block: { reason: "not_approved" } },
    ]);
  });

  it("withholds a project with no review record as no_review", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const { catalog, excluded } = buildDeployCatalog(store, {});
    expect(catalog).toEqual({});
    expect(excluded).toEqual([{ projectId: "room-1", block: { reason: "no_review" } }]);
  });

  it("is empty for an empty repository", () => {
    expect(buildDeployCatalog(emptyStore(), {})).toEqual({ catalog: {}, excluded: [] });
  });

  it("keys the catalog by the scene's runtime sceneId, not the project id", () => {
    // Project id "proj-1" holds a scene whose runtime sceneId is "level-1".
    const store = storeWith(["proj-1", scene("level-1")]);
    const { catalog } = buildDeployCatalog(store, { "proj-1": approvedRecord("proj-1", 1) });
    // The room/client load by sceneId, so the catalog is keyed by it — the
    // project id is deliberately NOT a key.
    expect(Object.keys(catalog)).toEqual(["level-1"]);
    expect(catalog["level-1"]).toEqual(scene("level-1"));
    expect(catalog["proj-1"]).toBeUndefined();
  });

  it("withholds a later project that clashes on sceneId, keeping the first (id order)", () => {
    // Two approved projects whose approved scenes share a runtime sceneId — a
    // genuine deploy ambiguity. "a" (first in id order) keeps the slot.
    const store = storeWith(["a", scene("shared")], ["b", scene("shared")]);
    const reviews: ReviewMap = {
      a: approvedRecord("a", 1),
      b: approvedRecord("b", 1),
    };
    const { catalog, excluded } = buildDeployCatalog(store, reviews);
    expect(Object.keys(catalog)).toEqual(["shared"]);
    expect(catalog["shared"]).toEqual(scene("shared"));
    // The loser is audited, not silently overwritten.
    expect(excluded).toEqual([
      { projectId: "b", block: { reason: "scene_id_conflict", sceneId: "shared", claimedBy: "a" } },
    ]);
  });
});

describe("PublishRegistry façade", () => {
  it("delegates resolve / canDeploy / catalog to the pure functions", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const registry = new PublishRegistry(store, { "room-1": approvedRecord("room-1", 1) });

    expect(registry.canDeploy("room-1")).toBe(true);
    expect(registry.resolve("room-1")).toMatchObject({ ok: true, version: 1 });
    expect(Object.keys(registry.catalog().catalog)).toEqual(["room-1"]);
  });

  it("reflects fresh approval state after update()", () => {
    const store = storeWith(["room-1", scene("room-1")]);
    const registry = new PublishRegistry(store, { "room-1": initialReviewRecord("room-1") });
    expect(registry.canDeploy("room-1")).toBe(false);

    registry.update(store, { "room-1": approvedRecord("room-1", 1) });
    expect(registry.canDeploy("room-1")).toBe(true);
  });

  it("gates canDeploy by runtime sceneId, while resolve stays keyed by project id", () => {
    // Project id "proj-1" ≠ its scene's runtime sceneId "level-1".
    const store = storeWith(["proj-1", scene("level-1")]);
    const registry = new PublishRegistry(store, { "proj-1": approvedRecord("proj-1", 1) });

    // The gate the room consults speaks sceneId (loadScene targets / client catalog).
    expect(registry.canDeploy("level-1")).toBe(true);
    expect(registry.canDeploy("proj-1")).toBe(false); // the project id is NOT a runtime target
    // The authoring lookup is still per-project (by project id).
    expect(registry.resolve("proj-1")).toMatchObject({ ok: true, version: 1 });
    expect(Object.keys(registry.catalog().catalog)).toEqual(["level-1"]);
  });
});
