import { describe, it, expect } from "vitest";
import {
  SceneSchema,
  Vec3Schema,
  TransformSchema,
  ActionSchema,
  TriggerSchema,
  ALLOWED_ACTION_TYPES,
  type Scene,
} from "./scene-schema.js";

const validScene: Scene = {
  version: 1,
  sceneId: "scene-001",
  entities: [
    {
      id: "cube",
      model: "cube.glb",
      transform: { position: [0, 0, 0] },
      triggers: [
        {
          on: "gaze",
          duration: 1.5,
          actions: [{ type: "playAnim", target: "cube", clip: "spin" }],
        },
      ],
    },
  ],
};

describe("Vec3Schema", () => {
  it("accepts a 3-number tuple", () => {
    expect(Vec3Schema.safeParse([1, 2, 3]).success).toBe(true);
  });

  it("rejects wrong-length tuples", () => {
    expect(Vec3Schema.safeParse([1, 2]).success).toBe(false);
    expect(Vec3Schema.safeParse([1, 2, 3, 4]).success).toBe(false);
  });

  it("rejects non-number members", () => {
    expect(Vec3Schema.safeParse([1, "2", 3]).success).toBe(false);
  });

  it("rejects non-finite members (Infinity / -Infinity / NaN)", () => {
    // z.number() accepts ±Infinity; an infinite transform would corrupt the
    // scene graph, so .finite() must reject it before it reaches the engine.
    expect(Vec3Schema.safeParse([Infinity, 0, 0]).success).toBe(false);
    expect(Vec3Schema.safeParse([0, -Infinity, 0]).success).toBe(false);
    expect(Vec3Schema.safeParse([0, 0, NaN]).success).toBe(false);
  });
});

describe("TransformSchema", () => {
  it("requires position and allows optional rotation/scale", () => {
    expect(TransformSchema.safeParse({ position: [0, 0, 0] }).success).toBe(true);
    expect(
      TransformSchema.safeParse({
        position: [0, 0, 0],
        rotation: [0, 1, 0],
        scale: [1, 1, 1],
      }).success,
    ).toBe(true);
  });

  it("rejects a transform missing position", () => {
    expect(TransformSchema.safeParse({ scale: [1, 1, 1] }).success).toBe(false);
  });
});

describe("ActionSchema", () => {
  it("accepts each whitelisted action shape", () => {
    expect(
      ActionSchema.safeParse({ type: "playAnim", target: "a", clip: "c" }).success,
    ).toBe(true);
    expect(
      ActionSchema.safeParse({ type: "loadScene", sceneId: "s2" }).success,
    ).toBe(true);
    expect(
      ActionSchema.safeParse({ type: "playSound", sound: "ping", volume: 0.5 })
        .success,
    ).toBe(true);
    expect(
      ActionSchema.safeParse({ type: "setVisible", target: "a", visible: false })
        .success,
    ).toBe(true);
  });

  it("rejects an action type outside the whitelist", () => {
    expect(
      ActionSchema.safeParse({ type: "deleteSystem", target: "a" }).success,
    ).toBe(false);
  });

  it("rejects volume outside 0..1", () => {
    expect(
      ActionSchema.safeParse({ type: "playSound", sound: "x", volume: 2 }).success,
    ).toBe(false);
  });

  it("rejects empty string fields", () => {
    expect(
      ActionSchema.safeParse({ type: "playAnim", target: "", clip: "c" }).success,
    ).toBe(false);
  });
});

describe("TriggerSchema", () => {
  it("requires at least one action", () => {
    expect(
      TriggerSchema.safeParse({ on: "select", actions: [] }).success,
    ).toBe(false);
  });

  it("rejects unknown trigger events", () => {
    expect(
      TriggerSchema.safeParse({
        on: "telepathy",
        actions: [{ type: "loadScene", sceneId: "s" }],
      }).success,
    ).toBe(false);
  });

  it("rejects negative duration", () => {
    expect(
      TriggerSchema.safeParse({
        on: "gaze",
        duration: -1,
        actions: [{ type: "loadScene", sceneId: "s" }],
      }).success,
    ).toBe(false);
  });

  it("rejects an infinite duration", () => {
    // .nonnegative() alone allows Infinity; a gaze dwell that never fires (or
    // a NaN dwell) must not slip past the gate.
    expect(
      TriggerSchema.safeParse({
        on: "gaze",
        duration: Infinity,
        actions: [{ type: "loadScene", sceneId: "s" }],
      }).success,
    ).toBe(false);
  });
});

describe("SceneSchema", () => {
  it("accepts a fully-formed scene", () => {
    expect(SceneSchema.safeParse(validScene).success).toBe(true);
  });

  it("accepts a scene with no triggers and an asset budget", () => {
    const result = SceneSchema.safeParse({
      version: 1,
      sceneId: "s",
      entities: [{ id: "e", model: "m.glb", transform: { position: [0, 0, 0] } }],
      assetBudget: { maxTriangles: 100000, maxTextureMB: 32 },
    });
    expect(result.success).toBe(true);
  });

  it("rejects a wrong version literal", () => {
    expect(
      SceneSchema.safeParse({ ...validScene, version: 2 }).success,
    ).toBe(false);
  });

  it("rejects a missing sceneId", () => {
    const { sceneId: _omit, ...rest } = validScene;
    expect(SceneSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects an infinite asset-budget maxTextureMB", () => {
    // .positive() allows Infinity; an unbounded texture budget is meaningless
    // and could pass the asset-budget check vacuously, so .finite() gates it.
    const result = SceneSchema.safeParse({
      version: 1,
      sceneId: "s",
      entities: [{ id: "e", model: "m.glb", transform: { position: [0, 0, 0] } }],
      assetBudget: { maxTextureMB: Infinity },
    });
    expect(result.success).toBe(false);
  });

  it("accepts an entity declaring an initial visibility", () => {
    const result = SceneSchema.safeParse({
      version: 1,
      sceneId: "s",
      entities: [
        { id: "rune", model: "m.glb", transform: { position: [0, 0, 0] }, visible: false },
      ],
    });
    expect(result.success).toBe(true);
  });

  it("rejects a non-boolean visible field", () => {
    const result = SceneSchema.safeParse({
      version: 1,
      sceneId: "s",
      entities: [
        { id: "rune", model: "m.glb", transform: { position: [0, 0, 0] }, visible: "no" },
      ],
    });
    expect(result.success).toBe(false);
  });
});

describe("ALLOWED_ACTION_TYPES", () => {
  it("lists exactly the four whitelisted action types", () => {
    expect([...ALLOWED_ACTION_TYPES].sort()).toEqual(
      ["loadScene", "playAnim", "playSound", "setVisible"].sort(),
    );
  });

  it("is derived from ActionSchema's union members (cannot drift from the schema)", () => {
    // The discriminated union IS the whitelist, so the exported list must equal
    // the `type` literal of every member, in declaration order.
    const fromUnion = ActionSchema.options.map((member) => member.shape.type.value);
    expect([...ALLOWED_ACTION_TYPES]).toEqual(fromUnion);
  });
});
