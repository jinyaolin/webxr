import { describe, it, expect } from "vitest";
import {
  emptyStore,
  createScene,
  saveVersion,
  rollback,
  deleteScene,
  getLatest,
  getVersion,
  getHistory,
  listScenes,
  SceneRepository,
  type SceneStore,
} from "./scene-repository.js";
import type { Scene, Entity, Vec3 } from "../scene-schema/scene-schema.js";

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

/** Create a store seeded with one project at v1; asserts the create succeeded. */
function seeded(sceneId = "s", s: Scene = scene(sceneId)): SceneStore {
  const r = createScene(emptyStore(), sceneId, s);
  if (!r.ok) throw new Error("seed failed");
  return r.store;
}

describe("emptyStore", () => {
  it("starts with no projects", () => {
    expect(emptyStore()).toEqual({ scenes: {} });
    expect(listScenes(emptyStore())).toEqual([]);
  });
});

describe("createScene", () => {
  it("creates a project at version 1", () => {
    const r = createScene(emptyStore(), "s", scene("s", [entity("a")]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const latest = getLatest(r.store, "s");
    expect(latest?.version).toBe(1);
    expect(latest?.scene.entities[0]?.id).toBe("a");
  });

  it("attaches optional author/message provenance", () => {
    const r = createScene(emptyStore(), "s", scene("s"), {
      author: "ai-1",
      message: "initial draft",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = getVersion(r.store, "s", 1);
    expect(v?.author).toBe("ai-1");
    expect(v?.message).toBe("initial draft");
  });

  it("omits provenance fields when none supplied", () => {
    const v = getLatest(seeded(), "s");
    expect(v).toBeDefined();
    expect("author" in v!).toBe(false);
    expect("message" in v!).toBe(false);
    expect("restoredFrom" in v!).toBe(false);
  });

  it("rejects a duplicate id with scene_exists", () => {
    const store = seeded("s");
    const r = createScene(store, "s", scene("s"));
    expect(r).toEqual({ ok: false, error: { code: "scene_exists", sceneId: "s" } });
  });

  it("does not mutate the input store", () => {
    const before = emptyStore();
    createScene(before, "s", scene("s"));
    expect(before).toEqual({ scenes: {} });
  });
});

describe("saveVersion", () => {
  it("appends a higher revision", () => {
    let store = seeded("s", scene("s", [entity("a")]));
    const r = saveVersion(store, "s", scene("s", [entity("a"), entity("b")]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    store = r.store;
    expect(getLatest(store, "s")?.version).toBe(2);
    expect(getHistory(store, "s")?.map((v) => v.version)).toEqual([1, 2]);
    expect(getLatest(store, "s")?.scene.entities).toHaveLength(2);
  });

  it("keeps earlier revisions intact (append-only)", () => {
    let store = seeded("s", scene("s", [entity("a")]));
    store = (saveVersion(store, "s", scene("s", [entity("z")])) as { store: SceneStore }).store;
    expect(getVersion(store, "s", 1)?.scene.entities[0]?.id).toBe("a");
    expect(getVersion(store, "s", 2)?.scene.entities[0]?.id).toBe("z");
  });

  it("rejects saving to a missing project with scene_not_found", () => {
    const r = saveVersion(emptyStore(), "ghost", scene("ghost"));
    expect(r).toEqual({ ok: false, error: { code: "scene_not_found", sceneId: "ghost" } });
  });
});

describe("rollback", () => {
  it("restores old content as a new revision tagged restoredFrom", () => {
    let store = seeded("s", scene("s", [entity("a")]));
    store = (saveVersion(store, "s", scene("s", [entity("b")])) as { store: SceneStore }).store;
    const r = rollback(store, "s", 1, { message: "undo" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    store = r.store;
    const v3 = getLatest(store, "s");
    expect(v3?.version).toBe(3);
    expect(v3?.restoredFrom).toBe(1);
    expect(v3?.message).toBe("undo");
    expect(v3?.scene.entities[0]?.id).toBe("a");
  });

  it("is non-destructive: source and intervening revisions remain", () => {
    let store = seeded("s", scene("s", [entity("a")]));
    store = (saveVersion(store, "s", scene("s", [entity("b")])) as { store: SceneStore }).store;
    store = (rollback(store, "s", 1) as { store: SceneStore }).store;
    expect(getHistory(store, "s")?.map((v) => v.version)).toEqual([1, 2, 3]);
    expect(getVersion(store, "s", 1)?.scene.entities[0]?.id).toBe("a");
    expect(getVersion(store, "s", 2)?.scene.entities[0]?.id).toBe("b");
  });

  it("rejects rollback on a missing project with scene_not_found", () => {
    const r = rollback(emptyStore(), "ghost", 1);
    expect(r).toEqual({ ok: false, error: { code: "scene_not_found", sceneId: "ghost" } });
  });

  it("rejects rollback to a missing revision with version_not_found", () => {
    const r = rollback(seeded("s"), "s", 9);
    expect(r).toEqual({
      ok: false,
      error: { code: "version_not_found", sceneId: "s", version: 9 },
    });
  });
});

describe("deleteScene", () => {
  it("removes a project and its whole history", () => {
    const r = deleteScene(seeded("s"), "s");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(getLatest(r.store, "s")).toBeUndefined();
    expect(listScenes(r.store)).toEqual([]);
  });

  it("rejects deleting a missing project with scene_not_found", () => {
    const r = deleteScene(emptyStore(), "ghost");
    expect(r).toEqual({ ok: false, error: { code: "scene_not_found", sceneId: "ghost" } });
  });

  it("does not mutate the input store", () => {
    const store = seeded("s");
    deleteScene(store, "s");
    expect(getLatest(store, "s")).toBeDefined();
  });
});

describe("read helpers on a missing project", () => {
  it("getLatest/getVersion/getHistory return undefined", () => {
    const store = emptyStore();
    expect(getLatest(store, "ghost")).toBeUndefined();
    expect(getVersion(store, "ghost", 1)).toBeUndefined();
    expect(getHistory(store, "ghost")).toBeUndefined();
  });

  it("getVersion returns undefined for an absent revision", () => {
    expect(getVersion(seeded("s"), "s", 2)).toBeUndefined();
  });

  it("getHistory returns a copy that does not affect the store", () => {
    const store = seeded("s");
    const history = getHistory(store, "s");
    expect(history).toHaveLength(1);
    history!.push(history![0]!);
    expect(getHistory(store, "s")).toHaveLength(1);
  });
});

describe("listScenes", () => {
  it("summarizes every project, sorted by id", () => {
    let store = seeded("beta");
    store = (createScene(store, "alpha", scene("alpha")) as { store: SceneStore }).store;
    store = (saveVersion(store, "beta", scene("beta")) as { store: SceneStore }).store;
    expect(listScenes(store)).toEqual([
      { sceneId: "alpha", latest: 1, versionCount: 1 },
      { sceneId: "beta", latest: 2, versionCount: 2 },
    ]);
  });
});

describe("snapshot isolation (structuredClone on write)", () => {
  it("createScene stores a snapshot the caller cannot retroactively mutate", () => {
    const live = scene("s", [entity("a")]);
    const store = seeded("s", live);
    live.entities[0]!.id = "mutated";
    live.entities.push(entity("b"));
    const stored = getVersion(store, "s", 1)!.scene;
    expect(stored.entities).toHaveLength(1);
    expect(stored.entities[0]?.id).toBe("a");
  });

  it("saveVersion stores a snapshot independent of the caller's object", () => {
    let store = seeded("s");
    const live = scene("s", [entity("a")]);
    store = (saveVersion(store, "s", live) as { store: SceneStore }).store;
    live.entities[0]!.id = "mutated";
    expect(getVersion(store, "s", 2)?.scene.entities[0]?.id).toBe("a");
  });

  it("rollback snapshots the source content, not a shared reference", () => {
    let store = seeded("s", scene("s", [entity("a")]));
    store = (saveVersion(store, "s", scene("s", [entity("b")])) as { store: SceneStore }).store;
    store = (rollback(store, "s", 1) as { store: SceneStore }).store;
    const restored = getVersion(store, "s", 3)!.scene;
    const source = getVersion(store, "s", 1)!.scene;
    expect(restored).not.toBe(source);
    expect(restored.entities[0]?.id).toBe("a");
  });
});

describe("snapshot isolation (read returns clones, not live aliases)", () => {
  it("getVersion hands back a scene the caller cannot mutate into the store", () => {
    const store = seeded("s", scene("s", [entity("a")]));
    const got = getVersion(store, "s", 1)!;
    got.scene.entities[0]!.id = "mutated";
    got.scene.entities.push(entity("b"));
    // The store is untouched: a fresh read still sees the original content.
    const fresh = getVersion(store, "s", 1)!.scene;
    expect(fresh.entities).toHaveLength(1);
    expect(fresh.entities[0]?.id).toBe("a");
  });

  it("getLatest hands back a clone, not the stored revision", () => {
    const store = seeded("s", scene("s", [entity("a")]));
    const got = getLatest(store, "s")!;
    got.scene.entities[0]!.id = "mutated";
    expect(getLatest(store, "s")?.scene.entities[0]?.id).toBe("a");
  });

  it("getHistory clones each revision's scene, not just the array", () => {
    let store = seeded("s", scene("s", [entity("a")]));
    store = (saveVersion(store, "s", scene("s", [entity("b")])) as { store: SceneStore }).store;
    const history = getHistory(store, "s")!;
    // Mutating a scene reached through the history must not rewrite the store.
    history[0]!.scene.entities[0]!.id = "mutated";
    expect(getVersion(store, "s", 1)?.scene.entities[0]?.id).toBe("a");
  });

  it("two reads of the same revision are independent objects", () => {
    const store = seeded("s", scene("s", [entity("a")]));
    const first = getVersion(store, "s", 1)!;
    const second = getVersion(store, "s", 1)!;
    expect(first).not.toBe(second);
    expect(first.scene).not.toBe(second.scene);
    first.scene.entities[0]!.id = "mutated";
    expect(second.scene.entities[0]?.id).toBe("a");
  });
});

describe("SceneRepository façade", () => {
  it("creates, saves, and reads the latest revision", () => {
    const repo = new SceneRepository();
    expect(repo.create("s", scene("s", [entity("a")])).ok).toBe(true);
    expect(repo.save("s", scene("s", [entity("b")])).ok).toBe(true);
    expect(repo.latest("s")?.version).toBe(2);
    expect(repo.version("s", 1)?.scene.entities[0]?.id).toBe("a");
    expect(repo.history("s")?.map((v) => v.version)).toEqual([1, 2]);
    expect(repo.list()).toEqual([{ sceneId: "s", latest: 2, versionCount: 2 }]);
  });

  it("rolls back through the façade", () => {
    const repo = new SceneRepository();
    repo.create("s", scene("s", [entity("a")]));
    repo.save("s", scene("s", [entity("b")]));
    expect(repo.rollback("s", 1).ok).toBe(true);
    expect(repo.latest("s")?.version).toBe(3);
    expect(repo.latest("s")?.restoredFrom).toBe(1);
  });

  it("deletes through the façade", () => {
    const repo = new SceneRepository();
    repo.create("s", scene("s"));
    expect(repo.delete("s").ok).toBe(true);
    expect(repo.latest("s")).toBeUndefined();
  });

  it("does not advance state on a failed mutation", () => {
    const repo = new SceneRepository();
    repo.create("s", scene("s"));
    const before = repo.state;
    expect(repo.create("s", scene("s")).ok).toBe(false);
    expect(repo.save("ghost", scene("ghost")).ok).toBe(false);
    expect(repo.rollback("s", 9).ok).toBe(false);
    expect(repo.delete("ghost").ok).toBe(false);
    expect(repo.state).toBe(before);
  });

  it("accepts an injected initial store", () => {
    const repo = new SceneRepository(seeded("s"));
    expect(repo.latest("s")?.version).toBe(1);
  });
});
