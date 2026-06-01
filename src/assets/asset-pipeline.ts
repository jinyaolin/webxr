import { z } from "zod";
import type { Scene } from "../scene-schema/scene-schema.js";
import { AssetVariantSchema, selectVariant } from "./asset-variants.js";
import type { AssetCapability, AssetVariant } from "./asset-variants.js";

/**
 * Asset pipeline — the headless planning half of "real glb delivery" (FR-AS*,
 * spec §3.3, verified per §5.2 tier T1). A Layer 1 scene only *references* models
 * by name (`entity.model = "door.glb"`); the bytes live elsewhere — on a CDN,
 * content-addressed and compressed. This module is the pure bridge between the
 * two: an **asset manifest** says where each model loads from, and two pure
 * functions answer "what does this scene need?" and "what should I preload next?".
 *
 * It is deliberately engine-free, the asset analog of how `XrSceneHost` hides the
 * renderer: the actual byte fetch + glb instantiation is a thin adapter that
 * *consumes* this plan, so everything decidable without a network — dedup, cache
 * hits, prefetch sets — stays unit-testable. Pairs with `asset-budget` (which
 * prices a scene's assets) and the client's `SceneCatalog` (id → content).
 */

export const AssetEntrySchema = z.object({
  /**
   * Where the model's glb (and its textures) is fetched from — a CDN URL. This is
   * also the **raw, universally-loadable fallback**: it needs no decoder, so it
   * resolves even when the device supports no compression and even when `variants`
   * (below) lists encodings this device can't decode.
   */
  url: z.string().min(1),
  /** Compressed download size in bytes, when known (informs prefetch/budgets). */
  bytes: z.number().int().nonnegative().optional(),
  /** Subresource-integrity hash (e.g. "sha256-…") for content-addressed caching. */
  integrity: z.string().min(1).optional(),
  /**
   * Compressed encodings of this model (Draco/meshopt geometry, KTX2/Basis
   * textures), each declaring the decoders it `requires`. When a device's
   * `capabilities` are supplied to {@link resolveSceneAssets}/{@link planPrefetch},
   * the smallest variant the device can decode is chosen; the flat `url`/`bytes`/
   * `integrity` above are folded in as the always-loadable raw fallback. Omitted
   * (or no capabilities supplied) = raw only — the exact pre-compression behaviour.
   */
  variants: z.array(AssetVariantSchema).optional(),
});

/** Model id (as referenced by `entity.model`) -> where/how to fetch it. */
export const AssetManifestSchema = z.record(z.string(), AssetEntrySchema);

export type AssetEntry = z.infer<typeof AssetEntrySchema>;
export type AssetManifest = z.infer<typeof AssetManifestSchema>;

/**
 * A concrete asset to fetch: the model id plus the URL/bytes/integrity of the
 * *chosen* encoding. Deliberately a flat shape rather than `extends AssetEntry` —
 * once a variant is selected the alternatives are spent, so a `ResolvedAsset`
 * never carries `variants` (the byte-fetching adapter downstream only ever needs
 * one URL).
 */
export interface ResolvedAsset {
  /** The model id referenced by `entity.model`. */
  model: string;
  /** The CDN URL of the chosen encoding (raw or compressed). */
  url: string;
  /** The chosen encoding's download size in bytes, when known. */
  bytes?: number;
  /** The chosen encoding's subresource-integrity hash, when present. */
  integrity?: string;
}

/**
 * Build a {@link ResolvedAsset}, including the optional fields only when present —
 * `exactOptionalPropertyTypes` forbids assigning `undefined` to an optional, so we
 * add `bytes`/`integrity` conditionally rather than spreading.
 */
function toResolvedAsset(
  model: string,
  picked: { url: string; bytes?: number | undefined; integrity?: string | undefined },
): ResolvedAsset {
  const resolved: ResolvedAsset = { model, url: picked.url };
  if (picked.bytes !== undefined) resolved.bytes = picked.bytes;
  if (picked.integrity !== undefined) resolved.integrity = picked.integrity;
  return resolved;
}

/**
 * Resolve one manifest entry to the concrete asset to fetch. With no device
 * capabilities (or no declared `variants`) this is the flat raw entry — byte-for-
 * byte the pre-compression behaviour. With capabilities, the entry's compressed
 * variants *plus* the implicit raw fallback (the flat `url`/`bytes`/`integrity`,
 * which requires no decoder) are ranked by {@link selectVariant}, so the device
 * gets the smallest encoding it can actually decode — falling back to raw when it
 * can decode none of the compressed ones.
 */
function resolveEntry(
  model: string,
  entry: AssetEntry,
  capabilities: ReadonlySet<AssetCapability> | undefined,
): ResolvedAsset {
  if (
    capabilities === undefined ||
    entry.variants === undefined ||
    entry.variants.length === 0
  ) {
    return toResolvedAsset(model, entry);
  }
  const raw: AssetVariant = { url: entry.url, requires: [] };
  if (entry.bytes !== undefined) raw.bytes = entry.bytes;
  if (entry.integrity !== undefined) raw.integrity = entry.integrity;
  const chosen = selectVariant([...entry.variants, raw], capabilities) ?? raw;
  return toResolvedAsset(model, chosen);
}

export interface SceneAssetResolution {
  /** Unique, resolvable assets the scene needs, in first-appearance order. */
  assets: ResolvedAsset[];
  /** Models the scene references but the manifest doesn't list (dedup'd). */
  missing: string[];
}

/**
 * The unique set of assets a scene needs, resolved against the manifest. Models
 * are deduplicated (two doors share one download) in first-appearance order; a
 * model the manifest doesn't list is reported in `missing` — the asset analog of
 * the client's `missingScenes`, so "ready" can mean "every asset resolved".
 *
 * When `capabilities` is supplied, each entry resolves to the smallest compressed
 * variant the device can decode (falling back to the raw `url`); omit it for the
 * raw-only behaviour the pre-compression callers rely on.
 */
export function resolveSceneAssets(
  scene: Scene,
  manifest: AssetManifest,
  capabilities?: Iterable<AssetCapability>,
): SceneAssetResolution {
  // Normalise to a Set once: capabilities may be a one-shot iterator, and
  // resolveEntry consults it per entity.
  const caps = capabilities === undefined ? undefined : new Set(capabilities);
  const assets: ResolvedAsset[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const entity of scene.entities) {
    if (seen.has(entity.model)) continue;
    seen.add(entity.model);
    const entry = manifest[entity.model];
    if (entry === undefined) {
      missing.push(entity.model);
      continue;
    }
    assets.push(resolveEntry(entity.model, entry, caps));
  }
  return { assets, missing };
}

export interface PrefetchPlan {
  /** Assets to preload for reachable next scenes — dedup'd, cache-aware, ordered. */
  prefetch: ResolvedAsset[];
  /** `loadScene` targets that aren't in the catalog, so can't be planned. */
  unknownScenes: string[];
  /** Models reachable scenes need but the manifest doesn't list (dedup'd). */
  missing: string[];
}

/** Distinct scene ids reachable from a scene via `loadScene` actions, in order. */
function reachableSceneIds(scene: Scene): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entity of scene.entities) {
    for (const trigger of entity.triggers ?? []) {
      for (const action of trigger.actions) {
        if (action.type !== "loadScene") continue;
        if (seen.has(action.sceneId)) continue;
        seen.add(action.sceneId);
        ids.push(action.sceneId);
      }
    }
  }
  return ids;
}

/**
 * Plan the prefetch for scenes reachable from `current` via its entities'
 * `loadScene` triggers (spec §3.3 "預取下一場景" — preload the next scene so a
 * switch isn't gated on a cold download). We union the unique models every
 * reachable scene needs, drop anything already loaded, resolve the rest against
 * the manifest, and return them in stable order. The current scene's own models
 * are implicitly cached (its world is on screen), so a model shared with a next
 * scene — the door lives in both rooms — is never re-fetched. Pure: it returns
 * the plan; fetching is the adapter's job.
 *
 * **Layer 2 reachability.** `reachableSceneIds` only sees Layer 1 `loadScene`
 * triggers; a scene reached purely through a Layer 2 sandbox `loadScene(...)`
 * call is invisible to static analysis and would always be cold-downloaded. The
 * optional `reachable` override lets the caller feed in extra next-scene ids it
 * knows about out-of-band (e.g. the `loadScene` targets a script may emit), which
 * are unioned with the Layer 1 set — first the declared triggers, then the
 * supplied ids, deduplicated — so those scenes get prefetched too.
 */
export function planPrefetch(args: {
  current: Scene;
  catalog: Record<string, Scene>;
  manifest: AssetManifest;
  /** Model ids already in memory beyond the current scene's (optional). */
  cached?: Iterable<string>;
  /**
   * Extra reachable next-scene ids beyond the Layer 1 `loadScene` triggers —
   * e.g. Layer 2 sandbox `loadScene` targets a static scan can't see. Unioned
   * with (and deduplicated against) the declared triggers.
   */
  reachable?: Iterable<string>;
  /**
   * The device's decoder capabilities. When supplied, prefetched assets resolve to
   * the same compressed variant the device will fetch at switch time (so the warm
   * cache matches the real load); omit for the raw-only behaviour.
   */
  capabilities?: Iterable<AssetCapability>;
}): PrefetchPlan {
  const { current, catalog, manifest } = args;
  const caps = args.capabilities === undefined ? undefined : new Set(args.capabilities);
  const cached = new Set<string>(args.cached ?? []);
  // The on-screen world is loaded, so its assets are cached by definition.
  for (const entity of current.entities) cached.add(entity.model);

  const prefetch: ResolvedAsset[] = [];
  const missing: string[] = [];
  const unknownScenes: string[] = [];
  const planned = new Set<string>();

  // Layer 1 triggers first, then any caller-supplied (e.g. Layer 2) targets;
  // dedup across both so an id reachable both ways is planned once, in order.
  const reachableScenes: string[] = [];
  const seenScene = new Set<string>();
  for (const id of [...reachableSceneIds(current), ...(args.reachable ?? [])]) {
    if (seenScene.has(id)) continue;
    seenScene.add(id);
    reachableScenes.push(id);
  }

  for (const sceneId of reachableScenes) {
    const next = catalog[sceneId];
    if (next === undefined) {
      unknownScenes.push(sceneId);
      continue;
    }
    for (const entity of next.entities) {
      const model = entity.model;
      if (cached.has(model) || planned.has(model)) continue;
      planned.add(model);
      const entry = manifest[model];
      if (entry === undefined) {
        missing.push(model);
        continue;
      }
      prefetch.push(resolveEntry(model, entry, caps));
    }
  }
  return { prefetch, unknownScenes, missing };
}
