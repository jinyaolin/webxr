import { describe, it, expect } from "vitest";
import type { Scene } from "../scene-schema/scene-schema.js";
import {
  AssetEntrySchema,
  AssetManifestSchema,
  resolveSceneAssets,
  planPrefetch,
  type AssetManifest,
} from "./asset-pipeline.js";

/** A scene with two doors (same model) + a floor; one model is unlisted. */
const roomOne: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [
    { id: "floor", model: "floor.glb", transform: { position: [0, 0, 0] } },
    {
      id: "door-a",
      model: "door.glb",
      transform: { position: [1, 0, 0] },
      triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] }],
    },
    { id: "door-b", model: "door.glb", transform: { position: [-1, 0, 0] } },
  ],
};

const roomTwo: Scene = {
  version: 1,
  sceneId: "room-2",
  entities: [
    { id: "floor", model: "floor.glb", transform: { position: [0, 0, 0] } },
    { id: "relic", model: "relic.glb", transform: { position: [0, 1, 0] } },
    {
      id: "door",
      model: "door.glb",
      transform: { position: [2, 0, 0] },
      triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-1" }] }],
    },
  ],
};

const manifest: AssetManifest = {
  "floor.glb": { url: "https://cdn/floor.glb", bytes: 1024 },
  "door.glb": { url: "https://cdn/door.glb", bytes: 2048, integrity: "sha256-door" },
  "relic.glb": { url: "https://cdn/relic.glb" },
};

describe("AssetEntrySchema", () => {
  it("accepts a url-only entry", () => {
    expect(AssetEntrySchema.safeParse({ url: "https://cdn/x.glb" }).success).toBe(true);
  });

  it("accepts url + bytes + integrity", () => {
    expect(
      AssetEntrySchema.safeParse({
        url: "https://cdn/x.glb",
        bytes: 4096,
        integrity: "sha256-abc",
      }).success,
    ).toBe(true);
  });

  it("rejects a missing or empty url", () => {
    expect(AssetEntrySchema.safeParse({}).success).toBe(false);
    expect(AssetEntrySchema.safeParse({ url: "" }).success).toBe(false);
  });

  it("rejects negative or non-integer bytes", () => {
    expect(AssetEntrySchema.safeParse({ url: "u", bytes: -1 }).success).toBe(false);
    expect(AssetEntrySchema.safeParse({ url: "u", bytes: 1.5 }).success).toBe(false);
  });

  it("rejects an empty integrity hash", () => {
    expect(AssetEntrySchema.safeParse({ url: "u", integrity: "" }).success).toBe(false);
  });

  it("accepts an entry declaring compressed variants", () => {
    expect(
      AssetEntrySchema.safeParse({
        url: "https://cdn/x.glb",
        bytes: 4096,
        variants: [{ url: "https://cdn/x.draco.glb", requires: ["draco"], bytes: 1200 }],
      }).success,
    ).toBe(true);
  });

  it("rejects a variant requiring an unknown capability", () => {
    expect(
      AssetEntrySchema.safeParse({
        url: "https://cdn/x.glb",
        variants: [{ url: "https://cdn/x.gz.glb", requires: ["gzip"] }],
      }).success,
    ).toBe(false);
  });
});

describe("AssetManifestSchema", () => {
  it("accepts a record of model id -> entry", () => {
    expect(AssetManifestSchema.safeParse(manifest).success).toBe(true);
  });

  it("accepts an empty manifest", () => {
    expect(AssetManifestSchema.safeParse({}).success).toBe(true);
  });

  it("rejects an entry with an invalid url", () => {
    expect(
      AssetManifestSchema.safeParse({ "m.glb": { url: "" } }).success,
    ).toBe(false);
  });
});

describe("resolveSceneAssets", () => {
  it("dedups a repeated model to a single asset, in first-appearance order", () => {
    const { assets, missing } = resolveSceneAssets(roomOne, manifest);
    expect(assets.map((a) => a.model)).toEqual(["floor.glb", "door.glb"]);
    expect(missing).toEqual([]);
  });

  it("carries through url, bytes, and integrity", () => {
    const { assets } = resolveSceneAssets(roomOne, manifest);
    const door = assets.find((a) => a.model === "door.glb");
    expect(door).toEqual({
      model: "door.glb",
      url: "https://cdn/door.glb",
      bytes: 2048,
      integrity: "sha256-door",
    });
  });

  it("reports models the manifest doesn't list, deduplicated", () => {
    const scene: Scene = {
      version: 1,
      sceneId: "s",
      entities: [
        { id: "a", model: "ghost.glb", transform: { position: [0, 0, 0] } },
        { id: "b", model: "ghost.glb", transform: { position: [0, 0, 0] } },
        { id: "c", model: "floor.glb", transform: { position: [0, 0, 0] } },
      ],
    };
    const { assets, missing } = resolveSceneAssets(scene, manifest);
    expect(assets.map((a) => a.model)).toEqual(["floor.glb"]);
    expect(missing).toEqual(["ghost.glb"]);
  });

  it("returns empty resolution for a scene with no entities", () => {
    const scene: Scene = { version: 1, sceneId: "empty", entities: [] };
    expect(resolveSceneAssets(scene, manifest)).toEqual({ assets: [], missing: [] });
  });
});

describe("planPrefetch", () => {
  const catalog: Record<string, Scene> = { "room-1": roomOne, "room-2": roomTwo };

  it("plans the reachable next scene's assets, resolved via the manifest", () => {
    const plan = planPrefetch({ current: roomOne, catalog, manifest });
    // room-1 reaches room-2; room-2 needs floor/relic/door. floor + door are
    // already on screen (current scene), so only relic is genuinely new.
    expect(plan.prefetch.map((a) => a.model)).toEqual(["relic.glb"]);
    expect(plan.unknownScenes).toEqual([]);
    expect(plan.missing).toEqual([]);
  });

  it("never re-prefetches a model the current scene already shows", () => {
    // door.glb and floor.glb live in both rooms; neither should be prefetched.
    const plan = planPrefetch({ current: roomOne, catalog, manifest });
    expect(plan.prefetch.map((a) => a.model)).not.toContain("door.glb");
    expect(plan.prefetch.map((a) => a.model)).not.toContain("floor.glb");
  });

  it("honors an explicit cached set", () => {
    const plan = planPrefetch({
      current: roomOne,
      catalog,
      manifest,
      cached: ["relic.glb"],
    });
    expect(plan.prefetch).toEqual([]);
  });

  it("dedups a model needed by multiple reachable scenes", () => {
    // A hub whose two doors both lead to scenes needing relic.glb.
    const hub: Scene = {
      version: 1,
      sceneId: "hub",
      entities: [
        {
          id: "door-x",
          model: "hub-door.glb",
          transform: { position: [0, 0, 0] },
          triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "a" }] }],
        },
        {
          id: "door-y",
          model: "hub-door.glb",
          transform: { position: [1, 0, 0] },
          triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "b" }] }],
        },
      ],
    };
    const sceneA: Scene = {
      version: 1,
      sceneId: "a",
      entities: [{ id: "r", model: "relic.glb", transform: { position: [0, 0, 0] } }],
    };
    const sceneB: Scene = {
      version: 1,
      sceneId: "b",
      entities: [{ id: "r2", model: "relic.glb", transform: { position: [0, 0, 0] } }],
    };
    const plan = planPrefetch({
      current: hub,
      catalog: { a: sceneA, b: sceneB },
      manifest,
    });
    expect(plan.prefetch.map((a) => a.model)).toEqual(["relic.glb"]);
  });

  it("reports a reachable scene the catalog doesn't have", () => {
    const plan = planPrefetch({ current: roomOne, catalog: {}, manifest });
    expect(plan.unknownScenes).toEqual(["room-2"]);
    expect(plan.prefetch).toEqual([]);
  });

  it("reports a reachable model the manifest doesn't list", () => {
    const sparseManifest: AssetManifest = {
      "floor.glb": { url: "https://cdn/floor.glb" },
      "door.glb": { url: "https://cdn/door.glb" },
    };
    const plan = planPrefetch({ current: roomOne, catalog, manifest: sparseManifest });
    expect(plan.missing).toEqual(["relic.glb"]);
    expect(plan.prefetch).toEqual([]);
  });

  it("plans nothing when no entity has a loadScene trigger", () => {
    const dead: Scene = {
      version: 1,
      sceneId: "dead-end",
      entities: [{ id: "floor", model: "floor.glb", transform: { position: [0, 0, 0] } }],
    };
    const plan = planPrefetch({ current: dead, catalog, manifest });
    expect(plan).toEqual({ prefetch: [], unknownScenes: [], missing: [] });
  });

  it("prefetches a Layer 2-only reachable scene supplied via `reachable`", () => {
    // A dead-end scene (no Layer 1 loadScene trigger) that a sandbox script can
    // still jump to via loadScene("room-2"). Static analysis sees nothing; the
    // caller feeds the known target through `reachable`, so it's prefetched.
    const sandboxRoom: Scene = {
      version: 1,
      sceneId: "sandbox-room",
      entities: [{ id: "floor", model: "floor.glb", transform: { position: [0, 0, 0] } }],
    };
    const cold = planPrefetch({ current: sandboxRoom, catalog, manifest });
    expect(cold.prefetch).toEqual([]);

    const warm = planPrefetch({
      current: sandboxRoom,
      catalog,
      manifest,
      reachable: ["room-2"],
    });
    // room-2 needs floor/relic/door; floor is on screen, so relic + door are new.
    expect(warm.prefetch.map((a) => a.model)).toEqual(["relic.glb", "door.glb"]);
    expect(warm.unknownScenes).toEqual([]);
  });

  it("unions and dedups `reachable` with the Layer 1 trigger targets", () => {
    // room-1 already reaches room-2 via a trigger; supplying room-2 again plus a
    // duplicate must not re-plan it, and order stays trigger-first.
    const plan = planPrefetch({
      current: roomOne,
      catalog,
      manifest,
      reachable: ["room-2", "room-2"],
    });
    expect(plan.prefetch.map((a) => a.model)).toEqual(["relic.glb"]);
    expect(plan.unknownScenes).toEqual([]);
  });

  it("reports a `reachable` scene id the catalog doesn't have", () => {
    const plan = planPrefetch({
      current: roomOne,
      catalog,
      manifest,
      reachable: ["ghost-room"],
    });
    // room-2 (trigger) resolves to relic; ghost-room is unknown.
    expect(plan.prefetch.map((a) => a.model)).toEqual(["relic.glb"]);
    expect(plan.unknownScenes).toEqual(["ghost-room"]);
  });

  it("dedups a scene id reachable via two separate triggers", () => {
    const twoDoors: Scene = {
      version: 1,
      sceneId: "two-doors",
      entities: [
        {
          id: "door-1",
          model: "door.glb",
          transform: { position: [0, 0, 0] },
          triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] }],
        },
        {
          id: "door-2",
          model: "door.glb",
          transform: { position: [1, 0, 0] },
          triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] }],
        },
      ],
    };
    const plan = planPrefetch({ current: twoDoors, catalog, manifest });
    // room-2 is resolved once even though two triggers reach it: door is already
    // on screen, so only floor + relic are prefetched (no duplicated pair).
    expect(plan.prefetch.map((a) => a.model)).toEqual(["floor.glb", "relic.glb"]);
    expect(plan.unknownScenes).toEqual([]);
  });
});

describe("capability-aware variant resolution", () => {
  /** floor declares a Draco variant + a Draco+KTX2 variant; raw url is the fallback. */
  const variantManifest: AssetManifest = {
    "floor.glb": {
      url: "https://cdn/floor.glb",
      bytes: 1024,
      integrity: "sha256-raw",
      variants: [
        {
          url: "https://cdn/floor.draco.glb",
          requires: ["draco"],
          bytes: 400,
          integrity: "sha256-draco",
        },
        {
          url: "https://cdn/floor.draco.ktx2.glb",
          requires: ["draco", "ktx2"],
          bytes: 220,
          integrity: "sha256-draco-ktx2",
        },
      ],
    },
    "door.glb": { url: "https://cdn/door.glb", bytes: 2048 },
    "relic.glb": {
      url: "https://cdn/relic.glb",
      variants: [{ url: "https://cdn/relic.draco.glb", requires: ["draco"], bytes: 64 }],
    },
  };

  it("resolves the raw url when no capabilities are supplied (pre-compression behaviour)", () => {
    const { assets } = resolveSceneAssets(roomOne, variantManifest);
    const floor = assets.find((a) => a.model === "floor.glb");
    expect(floor).toEqual({
      model: "floor.glb",
      url: "https://cdn/floor.glb",
      bytes: 1024,
      integrity: "sha256-raw",
    });
  });

  it("never carries `variants` through onto a resolved asset", () => {
    const { assets } = resolveSceneAssets(roomOne, variantManifest, ["draco"]);
    const floor = assets.find((a) => a.model === "floor.glb");
    expect(floor).not.toHaveProperty("variants");
  });

  it("picks the smallest variant the device can decode", () => {
    const { assets } = resolveSceneAssets(roomOne, variantManifest, ["draco", "ktx2"]);
    const floor = assets.find((a) => a.model === "floor.glb");
    // Both decoders → the 220-byte draco+ktx2 variant wins on size.
    expect(floor).toEqual({
      model: "floor.glb",
      url: "https://cdn/floor.draco.ktx2.glb",
      bytes: 220,
      integrity: "sha256-draco-ktx2",
    });
  });

  it("falls back past a variant whose decoder the device lacks", () => {
    const { assets } = resolveSceneAssets(roomOne, variantManifest, ["draco"]);
    const floor = assets.find((a) => a.model === "floor.glb");
    // draco only → the draco+ktx2 variant is ineligible, the 400-byte draco wins.
    expect(floor?.url).toBe("https://cdn/floor.draco.glb");
    expect(floor?.bytes).toBe(400);
  });

  it("falls back to the raw url when the device can decode no compressed variant", () => {
    const { assets } = resolveSceneAssets(roomOne, variantManifest, ["meshopt"]);
    const floor = assets.find((a) => a.model === "floor.glb");
    expect(floor?.url).toBe("https://cdn/floor.glb");
  });

  it("uses the raw url for an entry that declares no variants, even with capabilities", () => {
    const { assets } = resolveSceneAssets(roomOne, variantManifest, ["draco"]);
    const door = assets.find((a) => a.model === "door.glb");
    expect(door).toEqual({ model: "door.glb", url: "https://cdn/door.glb", bytes: 2048 });
  });

  it("threads capabilities through planPrefetch so warm bytes match the switch-time load", () => {
    const catalog: Record<string, Scene> = { "room-1": roomOne, "room-2": roomTwo };
    const plan = planPrefetch({
      current: roomOne,
      catalog,
      manifest: variantManifest,
      capabilities: ["draco"],
    });
    // room-1 reaches room-2 → relic is the only new model; its draco variant is chosen.
    const relic = plan.prefetch.find((a) => a.model === "relic.glb");
    expect(relic?.url).toBe("https://cdn/relic.draco.glb");
    expect(relic?.bytes).toBe(64);
  });

  it("planPrefetch without capabilities keeps the raw url (backward compatible)", () => {
    const catalog: Record<string, Scene> = { "room-1": roomOne, "room-2": roomTwo };
    const plan = planPrefetch({ current: roomOne, catalog, manifest: variantManifest });
    const relic = plan.prefetch.find((a) => a.model === "relic.glb");
    expect(relic?.url).toBe("https://cdn/relic.glb");
    expect(relic).not.toHaveProperty("bytes");
  });
});
