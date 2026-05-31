import { describe, it, expect } from "vitest";
import { validateSceneScript } from "./validate-scene.js";
import type { Scene } from "../scene-schema/scene-schema.js";

function baseScene(): Scene {
  return {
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
            actions: [{ type: "playAnim", target: "cube", clip: "spin" }],
          },
        ],
      },
    ],
  };
}

describe("validateSceneScript", () => {
  it("accepts a valid scene and returns the parsed data", () => {
    const result = validateSceneScript(baseScene());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.scene.sceneId).toBe("scene-001");
      expect(result.scene.entities).toHaveLength(1);
    }
  });

  it("accepts a scene with no entities", () => {
    const result = validateSceneScript({
      version: 1,
      sceneId: "empty",
      entities: [],
    });
    expect(result.ok).toBe(true);
  });

  it("accepts an entity with no triggers", () => {
    const result = validateSceneScript({
      version: 1,
      sceneId: "s",
      entities: [{ id: "e", model: "m.glb", transform: { position: [0, 0, 0] } }],
    });
    expect(result.ok).toBe(true);
  });

  it("reports a schema issue for malformed input", () => {
    const result = validateSceneScript({ version: 1, sceneId: "s" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.every((i) => i.code === "schema")).toBe(true);
      expect(result.issues.length).toBeGreaterThan(0);
    }
  });

  it("reports a schema issue with a dotted path", () => {
    const scene = baseScene();
    // @ts-expect-error intentionally break a nested field
    scene.entities[0].transform.position = [0, 0];
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues[0]?.path).toContain("entities.0.transform.position");
    }
  });

  it("rejects a disallowed action type at the schema layer", () => {
    const scene = baseScene();
    // @ts-expect-error inject an action outside the whitelist
    scene.entities[0].triggers[0].actions[0] = { type: "rm", target: "cube" };
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "schema")).toBe(true);
    }
  });

  it("detects duplicate entity ids", () => {
    const scene = baseScene();
    scene.entities.push({
      id: "cube",
      model: "other.glb",
      transform: { position: [1, 1, 1] },
      triggers: [],
    });
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "duplicate_entity_id")).toBe(
        true,
      );
    }
  });

  it("detects a playAnim target referencing an unknown entity", () => {
    const scene = baseScene();
    scene.entities[0]!.triggers![0]!.actions[0] = {
      type: "playAnim",
      target: "ghost",
      clip: "spin",
    };
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const issue = result.issues.find((i) => i.code === "unknown_reference");
      expect(issue?.path).toBe("entities.0.triggers.0.actions.0.target");
    }
  });

  it("detects a setVisible target referencing an unknown entity", () => {
    const scene = baseScene();
    scene.entities[0]!.triggers![0]!.actions = [
      { type: "setVisible", target: "nope", visible: true },
    ];
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((i) => i.code === "unknown_reference")).toBe(true);
    }
  });

  it("does not run reference checks for targetless actions", () => {
    const scene = baseScene();
    scene.entities[0]!.triggers![0]!.actions = [
      { type: "loadScene", sceneId: "other-scene" },
      { type: "playSound", sound: "ping" },
    ];
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(true);
  });

  it("accumulates multiple semantic issues at once", () => {
    const scene = baseScene();
    scene.entities.push({
      id: "cube",
      model: "dup.glb",
      transform: { position: [0, 0, 0] },
      triggers: [
        {
          on: "select",
          actions: [{ type: "setVisible", target: "missing", visible: false }],
        },
      ],
    });
    const result = validateSceneScript(scene);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const codes = new Set(result.issues.map((i) => i.code));
      expect(codes.has("duplicate_entity_id")).toBe(true);
      expect(codes.has("unknown_reference")).toBe(true);
    }
  });
});
