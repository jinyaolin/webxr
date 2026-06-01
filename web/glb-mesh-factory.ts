import {
  SceneLoader,
  Mesh,
  DracoCompression,
  KhronosTextureContainer2,
  MeshoptCompression,
} from "@babylonjs/core";
import type { Scene as BabylonScene, AbstractMesh } from "@babylonjs/core";
// Side-effect import: registers the glTF/glb loader plugin with SceneLoader.
import "@babylonjs/loaders/glTF";
import type { AssetLoader } from "../src/assets/asset-loader.js";
import type { ResolvedAsset } from "../src/assets/asset-pipeline.js";
import type { EntityMeshFactory } from "../src/runtime/babylon-scene-runtime.js";

export interface GlbDecoderOptions {
  /**
   * Base URL of the self-hosted Draco decoder files (default "/draco"). The
   * version-matched wrapper JS + wasm + JS fallback that gen-compressed.mjs copies
   * out of @babylonjs/core into web/draco/ are served by Vite at /draco/*.
   */
  dracoBaseUrl?: string;
  /**
   * URL of the KTX2 decoder JS module. Defaults to Babylon's CDN-hosted
   * `babylon.ktx2Decoder.js` — unlike Draco, it isn't bundled in @babylonjs/core,
   * so it can't be fully self-hosted from the npm package. Override to point at a
   * self-hosted copy once one is vendored.
   */
  ktx2DecoderUrl?: string;
  /**
   * URL of the meshopt decoder JS module. Defaults to Babylon's CDN-hosted
   * `meshopt_decoder.js` — like KTX2 (and unlike Draco) it isn't bundled in
   * @babylonjs/core, so it can't be fully self-hosted from the npm package yet.
   * Override to point at a self-hosted copy (e.g. vendored from `meshoptimizer`)
   * once one is in place.
   */
  meshoptDecoderUrl?: string;
}

/**
 * Wire the glb runtime decoders, the adapter half that *consumes* the
 * device-capability-aware variant selection brain (`src/assets/asset-variants.ts`
 * + `web/asset-capabilities.ts`): the brain picks the smallest encoding this
 * device can decode, and this points Babylon at the decoders that make that
 * decode real. Call once at startup, before any glb is parsed.
 *
 * **Draco** (exercised). Points `DracoCompression.Configuration` at the
 * self-hosted, version-matched decoder under {@link GlbDecoderOptions.dracoBaseUrl}
 * — fully offline, no CDN, no wrapper/wasm skew. This is the path the demo's
 * high-poly relic actually takes: its draco variant (`requires: ["draco"]`, ~12%
 * of raw) is chosen on any device whose detected capabilities include `draco`.
 *
 * **meshopt** (exercised). The OTHER geometry codec — the meshopt counterpart to
 * Draco. The glTF loader auto-decodes `EXT_meshopt_compression` via Babylon's
 * `MeshoptCompression.Default`, so the CDN-first path needs no wiring here at all
 * (just the side-effect loader import above) — exactly like KTX2. This is the path
 * the demo's high-poly idol torus takes: its meshopt variant (`requires:
 * ["meshopt"]`, ~19% of raw) is chosen on any device whose detected capabilities
 * include `meshopt` (WebAssembly present — its decoder is pure WASM like Draco).
 * Its decoder URL is overridable here ({@link GlbDecoderOptions.meshoptDecoderUrl})
 * for the same eventual self-hosting step as KTX2; by default it stays at the CDN.
 *
 * **KTX2/Basis** (exercised). The KTX2 container loader is registered with the
 * glTF loader (the side-effect import above) and its decoder module URL is
 * configurable here; by default it stays at Babylon's CDN. This is the path the
 * demo's textured mural takes: its ktx2 variant (`requires: ["ktx2"]`, ~6% of raw,
 * texture supercompressed to KTX2/ETC1S by the offline `basisu` encoder) is chosen
 * on any device whose detected capabilities include `ktx2`, and Babylon transcodes
 * it to a GPU-compressed texture. Self-hosting the KTX2/meshopt decoders (vendoring
 * `@babylonjs/ktx2decoder` / `meshoptimizer`'s `meshopt_decoder.js` and pointing
 * the URL options at them) is the remaining step to take them fully offline like
 * Draco.
 */
export function configureGlbDecoders(options: GlbDecoderOptions = {}): void {
  const dracoBase = options.dracoBaseUrl ?? "/draco";
  DracoCompression.Configuration = {
    decoder: {
      wasmUrl: `${dracoBase}/draco_wasm_wrapper_gltf.js`,
      wasmBinaryUrl: `${dracoBase}/draco_decoder_gltf.wasm`,
      fallbackUrl: `${dracoBase}/draco_decoder_gltf.js`,
    },
  };
  if (options.ktx2DecoderUrl !== undefined) {
    KhronosTextureContainer2.URLConfig = {
      ...KhronosTextureContainer2.URLConfig,
      jsDecoderModule: options.ktx2DecoderUrl,
    };
  }
  if (options.meshoptDecoderUrl !== undefined) {
    MeshoptCompression.Configuration = {
      decoder: { url: options.meshoptDecoderUrl },
    };
  }
}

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
