import type { Scene } from "../scene-schema/scene-schema.js";

/**
 * Per-scene asset budget checker (FR-AS5 / FR-E7, spec §3.3 asset pipeline,
 * verified headlessly per §5.2 tier T1).
 *
 * A Layer 1 scene only *references* models by name; the real geometry/texture
 * cost lives in the glb assets, not the JSON. So pricing a scene needs an
 * external **asset cost manifest** (produced offline by the asset pipeline,
 * e.g. gltf-transform inspection) mapping each model to its cost. This module
 * is pure: (scene, manifest) -> usage + budget violations, no I/O.
 *
 * Two cost dimensions are summed differently on purpose:
 *   - Triangles are a *render* cost: every entity instance draws its model's
 *     geometry, so triangles sum per entity (two doors = double the triangles).
 *   - Texture memory is a *VRAM* cost: identical assets are content-hash
 *     deduplicated (§3.3), so a model's textures are counted once however many
 *     entities reuse it.
 *
 * Violations are advisory: the editor/review stage surfaces them as warnings
 * (FR-E7 / FR-AS5), it is the caller's policy whether to block deployment.
 */

export interface AssetCost {
  /** Rendered triangle count for one instance of this model. */
  triangles: number;
  /** GPU texture memory for this model's textures, in megabytes. */
  textureMB: number;
}

/** Model name (as referenced by `entity.model`) -> its measured cost. */
export type AssetCostManifest = Record<string, AssetCost>;

export interface AssetUsage {
  /** Triangles summed across every entity instance (render cost). */
  triangles: number;
  /** Texture MB summed across unique models only (deduplicated VRAM cost). */
  textureMB: number;
  /** Total entities in the scene. */
  entityCount: number;
  /** Distinct, priced models contributing to `textureMB`. */
  uniqueModels: number;
}

export type BudgetViolation =
  | {
      code: "unknown_asset";
      /** Dotted path to the offending field, e.g. "entities.2.model". */
      path: string;
      model: string;
      message: string;
    }
  | { code: "triangles_exceeded"; limit: number; actual: number; message: string }
  | { code: "texture_exceeded"; limit: number; actual: number; message: string };

export type AssetBudgetResult =
  | { ok: true; usage: AssetUsage }
  | { ok: false; usage: AssetUsage; violations: BudgetViolation[] };

export function checkAssetBudget(
  scene: Scene,
  manifest: AssetCostManifest,
): AssetBudgetResult {
  const violations: BudgetViolation[] = [];
  let triangles = 0;
  let textureMB = 0;
  const countedModels = new Set<string>();

  for (const [entityIndex, entity] of scene.entities.entries()) {
    const cost = manifest[entity.model];
    if (cost === undefined) {
      // Can't price an unlisted asset — flag it; budget totals stay a lower bound.
      violations.push({
        code: "unknown_asset",
        path: `entities.${entityIndex}.model`,
        model: entity.model,
        message: `No asset cost for model "${entity.model}"; cannot verify budget.`,
      });
      continue;
    }
    triangles += cost.triangles;
    if (!countedModels.has(entity.model)) {
      countedModels.add(entity.model);
      textureMB += cost.textureMB;
    }
  }

  const usage: AssetUsage = {
    triangles,
    textureMB,
    entityCount: scene.entities.length,
    uniqueModels: countedModels.size,
  };

  const budget = scene.assetBudget;
  if (budget?.maxTriangles !== undefined && triangles > budget.maxTriangles) {
    violations.push({
      code: "triangles_exceeded",
      limit: budget.maxTriangles,
      actual: triangles,
      message: `Scene uses ${triangles} triangles, over budget ${budget.maxTriangles}.`,
    });
  }
  if (budget?.maxTextureMB !== undefined && textureMB > budget.maxTextureMB) {
    violations.push({
      code: "texture_exceeded",
      limit: budget.maxTextureMB,
      actual: textureMB,
      message: `Scene uses ${textureMB} MB of textures, over budget ${budget.maxTextureMB} MB.`,
    });
  }

  if (violations.length > 0) return { ok: false, usage, violations };
  return { ok: true, usage };
}
