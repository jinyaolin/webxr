import { describe, it, expect } from "vitest";
import { checkAssetBudget, type AssetCostManifest } from "./asset-budget.js";
import type { Scene, AssetBudget } from "../scene-schema/scene-schema.js";

function entity(id: string, model: string) {
  return { id, model, transform: { position: [0, 0, 0] as [number, number, number] } };
}

function scene(
  models: [id: string, model: string][],
  assetBudget?: AssetBudget,
): Scene {
  return {
    version: 1,
    sceneId: "s",
    entities: models.map(([id, model]) => entity(id, model)),
    ...(assetBudget ? { assetBudget } : {}),
  };
}

const manifest: AssetCostManifest = {
  "door.glb": { triangles: 1000, textureMB: 4 },
  "tree.glb": { triangles: 5000, textureMB: 8 },
};

describe("checkAssetBudget — usage accounting", () => {
  it("sums triangles per instance but textures per unique model", () => {
    const result = checkAssetBudget(
      scene([
        ["d1", "door.glb"],
        ["d2", "door.glb"],
        ["t1", "tree.glb"],
      ]),
      manifest,
    );
    expect(result.ok).toBe(true);
    expect(result.usage).toEqual({
      triangles: 1000 + 1000 + 5000,
      textureMB: 4 + 8, // door textures counted once despite two doors
      entityCount: 3,
      uniqueModels: 2,
    });
  });

  it("reports zero usage for an empty scene", () => {
    const result = checkAssetBudget(scene([]), manifest);
    expect(result).toEqual({
      ok: true,
      usage: { triangles: 0, textureMB: 0, entityCount: 0, uniqueModels: 0 },
    });
  });

  it("passes (no enforcement) when the scene declares no budget", () => {
    const result = checkAssetBudget(scene([["d1", "door.glb"]]), manifest);
    expect(result.ok).toBe(true);
    expect(result.usage.triangles).toBe(1000);
  });
});

describe("checkAssetBudget — budget enforcement", () => {
  it("stays ok when usage is exactly at the limit", () => {
    const result = checkAssetBudget(
      scene([["d1", "door.glb"]], { maxTriangles: 1000, maxTextureMB: 4 }),
      manifest,
    );
    expect(result.ok).toBe(true);
  });

  it("flags triangles over budget with limit and actual", () => {
    const result = checkAssetBudget(
      scene([["t1", "tree.glb"]], { maxTriangles: 3000 }),
      manifest,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected violation");
    expect(result.violations).toEqual([
      {
        code: "triangles_exceeded",
        limit: 3000,
        actual: 5000,
        message: "Scene uses 5000 triangles, over budget 3000.",
      },
    ]);
    expect(result.usage.triangles).toBe(5000);
  });

  it("flags textures over budget with limit and actual", () => {
    const result = checkAssetBudget(
      scene([["t1", "tree.glb"]], { maxTextureMB: 5 }),
      manifest,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected violation");
    expect(result.violations).toEqual([
      {
        code: "texture_exceeded",
        limit: 5,
        actual: 8,
        message: "Scene uses 8 MB of textures, over budget 5 MB.",
      },
    ]);
  });

  it("checks only the budget dimensions that are declared", () => {
    // textureMB would exceed (8 > 5) but only maxTriangles is set, so it's ignored.
    const result = checkAssetBudget(
      scene([["t1", "tree.glb"]], { maxTriangles: 9000 }),
      manifest,
    );
    expect(result.ok).toBe(true);
  });

  it("accumulates both dimension violations at once", () => {
    const result = checkAssetBudget(
      scene([["t1", "tree.glb"]], { maxTriangles: 1000, maxTextureMB: 1 }),
      manifest,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected violations");
    expect(result.violations.map((v) => v.code)).toEqual([
      "triangles_exceeded",
      "texture_exceeded",
    ]);
  });
});

describe("checkAssetBudget — unknown assets", () => {
  it("flags an entity whose model is absent from the manifest", () => {
    const result = checkAssetBudget(
      scene([
        ["d1", "door.glb"],
        ["g1", "ghost.glb"],
      ]),
      manifest,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected violation");
    expect(result.violations).toEqual([
      {
        code: "unknown_asset",
        path: "entities.1.model",
        model: "ghost.glb",
        message: 'No asset cost for model "ghost.glb"; cannot verify budget.',
      },
    ]);
    // Priced entities still contribute to the (lower-bound) usage totals.
    expect(result.usage).toEqual({
      triangles: 1000,
      textureMB: 4,
      entityCount: 2,
      uniqueModels: 1,
    });
  });

  it("reports unknown assets alongside an exceeded budget", () => {
    const result = checkAssetBudget(
      scene([
        ["g1", "ghost.glb"],
        ["t1", "tree.glb"],
      ], { maxTriangles: 1000 }),
      manifest,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected violations");
    expect(result.violations.map((v) => v.code)).toEqual([
      "unknown_asset",
      "triangles_exceeded",
    ]);
  });
});
