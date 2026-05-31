import { describe, it, expect } from "vitest";
import { diffScenes, hasChanges, type SceneDiff } from "./scene-diff.js";
import type { Scene, Entity, Vec3 } from "../scene-schema/scene-schema.js";

function entity(id: string, overrides: Partial<Entity> = {}): Entity {
  return {
    id,
    model: `${id}.glb`,
    transform: { position: [0, 0, 0] as Vec3 },
    ...overrides,
  };
}

function scene(entities: Entity[], overrides: Partial<Scene> = {}): Scene {
  return { version: 1, sceneId: "s", entities, ...overrides };
}

const emptyEntityDiff = { added: [], removed: [], changed: [] };

describe("diffScenes — no-op cases", () => {
  it("reports no changes between identical scenes", () => {
    const s = scene([entity("a"), entity("b")]);
    expect(diffScenes(s, s)).toEqual({
      sceneId: null,
      assetBudget: null,
      entities: emptyEntityDiff,
    });
    expect(hasChanges(diffScenes(s, s))).toBe(false);
  });

  it("ignores entity reordering (matched by id, not position)", () => {
    const before = scene([entity("a"), entity("b")]);
    const after = scene([entity("b"), entity("a")]);
    const diff = diffScenes(before, after);
    expect(diff.entities).toEqual(emptyEntityDiff);
    expect(hasChanges(diff)).toBe(false);
  });

  it("treats deep-equal transforms with different key order as unchanged", () => {
    const before = scene([
      entity("a", { transform: { position: [1, 2, 3], scale: [1, 1, 1] } }),
    ]);
    const after = scene([
      entity("a", { transform: { scale: [1, 1, 1], position: [1, 2, 3] } }),
    ]);
    expect(hasChanges(diffScenes(before, after))).toBe(false);
  });
});

describe("diffScenes — scene-level fields", () => {
  it("detects a scene rename", () => {
    const diff = diffScenes(
      scene([], { sceneId: "old" }),
      scene([], { sceneId: "new" }),
    );
    expect(diff.sceneId).toEqual({ before: "old", after: "new" });
    expect(hasChanges(diff)).toBe(true);
  });

  it("detects an asset budget being added", () => {
    const diff = diffScenes(
      scene([]),
      scene([], { assetBudget: { maxTriangles: 1000 } }),
    );
    expect(diff.assetBudget).toEqual({
      before: undefined,
      after: { maxTriangles: 1000 },
    });
  });

  it("detects an asset budget being removed", () => {
    const diff = diffScenes(
      scene([], { assetBudget: { maxTriangles: 1000 } }),
      scene([]),
    );
    expect(diff.assetBudget).toEqual({
      before: { maxTriangles: 1000 },
      after: undefined,
    });
  });

  it("detects an asset budget value edit", () => {
    const diff = diffScenes(
      scene([], { assetBudget: { maxTriangles: 1000 } }),
      scene([], { assetBudget: { maxTriangles: 2000 } }),
    );
    expect(diff.assetBudget).toEqual({
      before: { maxTriangles: 1000 },
      after: { maxTriangles: 2000 },
    });
  });

  it("treats an identical asset budget as unchanged", () => {
    const diff = diffScenes(
      scene([], { assetBudget: { maxTriangles: 1000, maxTextureMB: 4 } }),
      scene([], { assetBudget: { maxTriangles: 1000, maxTextureMB: 4 } }),
    );
    expect(diff.assetBudget).toBeNull();
  });
});

describe("diffScenes — entity add/remove", () => {
  it("lists added and removed entity ids", () => {
    const diff = diffScenes(
      scene([entity("a"), entity("b")]),
      scene([entity("b"), entity("c")]),
    );
    expect(diff.entities.added).toEqual(["c"]);
    expect(diff.entities.removed).toEqual(["a"]);
    expect(diff.entities.changed).toEqual([]);
  });
});

describe("diffScenes — per-entity field changes", () => {
  it("flags a model swap", () => {
    const diff = diffScenes(
      scene([entity("a", { model: "door.glb" })]),
      scene([entity("a", { model: "window.glb" })]),
    );
    expect(diff.entities.changed).toEqual([{ id: "a", fields: ["model"] }]);
  });

  it("flags a transform move", () => {
    const diff = diffScenes(
      scene([entity("a", { transform: { position: [0, 0, 0] } })]),
      scene([entity("a", { transform: { position: [1, 0, 0] } })]),
    );
    expect(diff.entities.changed).toEqual([{ id: "a", fields: ["transform"] }]);
  });

  it("flags trigger edits", () => {
    const diff = diffScenes(
      scene([entity("a")]),
      scene([
        entity("a", {
          triggers: [{ on: "select", actions: [{ type: "playSound", sound: "ping" }] }],
        }),
      ]),
    );
    expect(diff.entities.changed).toEqual([{ id: "a", fields: ["triggers"] }]);
  });

  it("reports multiple changed fields in a stable order", () => {
    const diff = diffScenes(
      scene([entity("a", { model: "door.glb", transform: { position: [0, 0, 0] } })]),
      scene([
        entity("a", {
          model: "window.glb",
          transform: { position: [9, 0, 0] },
          triggers: [{ on: "gaze", actions: [{ type: "setVisible", target: "a", visible: false }] }],
        }),
      ]),
    );
    expect(diff.entities.changed).toEqual([
      { id: "a", fields: ["model", "transform", "triggers"] },
    ]);
  });
});

describe("diffScenes — combined", () => {
  it("captures scene, budget, and entity changes together", () => {
    const before = scene([entity("a"), entity("b", { model: "old.glb" })], {
      sceneId: "lobby",
    });
    const after = scene(
      [entity("b", { model: "new.glb" }), entity("c")],
      { sceneId: "hall", assetBudget: { maxTextureMB: 16 } },
    );
    const diff: SceneDiff = diffScenes(before, after);
    expect(diff).toEqual({
      sceneId: { before: "lobby", after: "hall" },
      assetBudget: { before: undefined, after: { maxTextureMB: 16 } },
      entities: {
        added: ["c"],
        removed: ["a"],
        changed: [{ id: "b", fields: ["model"] }],
      },
    });
    expect(hasChanges(diff)).toBe(true);
  });
});
