import { SceneLoader, Mesh } from "@babylonjs/core";
import type { Scene as BabylonScene, AbstractMesh } from "@babylonjs/core";
// Side-effect import: registers the glTF/glb loader plugin with SceneLoader.
import "@babylonjs/loaders/glTF";
import type { AssetLoader } from "../src/assets/asset-loader.js";
import type { ResolvedAsset } from "../src/assets/asset-pipeline.js";
import type { EntityMeshFactory } from "../src/runtime/babylon-scene-runtime.js";

/**
 * The on-device, genuinely-headless-untestable last mile of the asset pipeline:
 * real glb *bytes → Babylon mesh*. It sits behind the `XrSceneHost` seam as a
 * concrete {@link EntityMeshFactory}, the production counterpart to the box
 * placeholder the runtime falls back to.
 *
 * It consumes the two pure halves built upstream:
 *   - {@link AssetLoader} (over an `AssetSource`) delivers each model's bytes once,
 *     deduped — this class never touches the network directly.
 *   - the planner's {@link ResolvedAsset}s (from `resolveSceneAssets` /
 *     `planPrefetch`) say which models to warm now vs. prefetch for the next scene.
 *
 * Parsing glb needs a browser (Blob URLs, a GL context), which is exactly why
 * this can't be unit-tested headlessly and is verified by a real-glb browser
 * smoke instead. The seam keeps that untestable surface tiny: everything above —
 * schema → validate → interpret → apply, and the loader/planner below — stays
 * headless. {@link warm} is async (fetch + parse), but {@link factory} is the
 * synchronous function the runtime calls per entity, so `loadScene` stays sync:
 * a model whose template is parsed is cloned; one still downloading returns
 * `undefined` and the runtime draws its placeholder box until a later re-load.
 */
export class GlbMeshFactory {
  private readonly loader: AssetLoader;
  /** model id → a hidden, merged template mesh we clone per entity. */
  private readonly templates = new Map<string, Mesh>();

  constructor(loader: AssetLoader) {
    this.loader = loader;
  }

  /** Whether a model's glb has been parsed into a clonable template. */
  hasTemplate(model: string): boolean {
    return this.templates.has(model);
  }

  /**
   * Fetch one model's bytes through the {@link AssetLoader}, parse the glb, and
   * bake its geometry into a single hidden template mesh. Idempotent (a warmed
   * model short-circuits) and best-effort: any failure — fetch error, empty/bad
   * glb — leaves the model template-less, so {@link factory} simply box-falls-back.
   * Resolves `true` when a template now exists.
   */
  async warm(asset: ResolvedAsset, scene: BabylonScene): Promise<boolean> {
    if (this.templates.has(asset.model)) return true;

    let bytes: ArrayBuffer;
    try {
      bytes = await this.loader.load(asset);
    } catch {
      return false;
    }

    const url = URL.createObjectURL(new Blob([bytes]));
    try {
      const container = await SceneLoader.LoadAssetContainerAsync(url, "", scene, null, ".glb");
      const geometry = container.meshes.filter(
        (m): m is Mesh => m instanceof Mesh && m.getTotalVertices() > 0,
      );
      // MergeMeshes bakes each source's world matrix (capturing the glTF→Babylon
      // handedness flip the loader's __root__ applies) into one mesh, and disposes
      // the sources. A single combined mesh keeps the seam's contract: the runtime
      // gets exactly one AbstractMesh it can name, transform and pick by entity id.
      const merged =
        geometry.length === 0
          ? null
          : Mesh.MergeMeshes(geometry, true, true, undefined, false, true);

      // Drop the loader's leftover transform nodes (the __root__); keep materials,
      // which the merged template still references.
      for (const node of container.transformNodes) node.dispose();

      if (merged === null) return false;
      merged.name = `__glb_tpl:${asset.model}`;
      merged.setEnabled(false); // the template never renders; we clone it per entity
      this.templates.set(asset.model, merged);
      return true;
    } catch {
      return false;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** Best-effort warm a batch of resolved assets; never rejects. */
  async warmAll(assets: Iterable<ResolvedAsset>, scene: BabylonScene): Promise<void> {
    await Promise.allSettled([...assets].map((asset) => this.warm(asset, scene)));
  }

  /**
   * The synchronous {@link EntityMeshFactory} the runtime consults per entity.
   * Clone the model's parsed template (the runtime renames/transforms/owns the
   * clone) or return `undefined` to fall back to the placeholder box when the
   * bytes haven't been parsed yet.
   */
  factory(): EntityMeshFactory {
    return (entity): AbstractMesh | undefined => {
      const template = this.templates.get(entity.model);
      if (template === undefined) return undefined;
      const clone = template.clone(entity.id);
      clone.setEnabled(true); // re-enable: the template is disabled
      return clone;
    };
  }
}
