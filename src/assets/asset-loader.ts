import type { ResolvedAsset } from "./asset-pipeline.js";

/**
 * Asset loader — the engine-facing *byte* half of "real glb delivery", the
 * counterpart to `asset-pipeline`'s pure planning half (FR-AS*, spec §3.3). The
 * planner answers "what does this scene need?" and "what should I preload?"; this
 * module answers "go get the bytes, but only once each".
 *
 * It splits along the same seam the rest of the codebase uses (pure brain + thin
 * transport, like `RoomServerLogic` over the `ws` socket, or `XrSceneHost` over
 * Babylon):
 *
 *   - {@link AssetSource} is the transport: a one-method interface that turns a
 *     resolved asset's URL into bytes. Where those bytes come from — `fetch`, the
 *     filesystem, an in-memory map in a test — is the environment-specific glue.
 *   - {@link AssetLoader} is the brain: it wraps a source and guarantees each
 *     model is fetched **at most once**, deduping both already-cached loads and
 *     concurrent in-flight ones (the same door referenced twice, or prefetched
 *     while still downloading, never doubles up). Pure coordination, no network,
 *     fully unit-testable with a fake source.
 *
 * What stays *out* of here, deliberately: turning bytes into Babylon meshes. That
 * last step (glb parse → mesh named per entity, box-fallback when an asset is
 * absent) is the genuinely headless-untestable adapter — it consumes a loaded
 * `ArrayBuffer` from this loader and lives behind the `XrSceneHost` seam, proven
 * by a real-glb browser smoke rather than a unit test.
 */

/** The slice of the Fetch API this seam needs — keeps the source mockable. */
export type FetchLike = (url: string) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/**
 * Where an asset's bytes come from. The thin, swappable transport under
 * {@link AssetLoader} — implement it for production (HTTP), for the dev page
 * (in-memory), or for tests (a controllable double).
 */
export interface AssetSource {
  /** Download the bytes for one resolved asset (its `url` says from where). */
  fetch(asset: ResolvedAsset): Promise<ArrayBuffer>;
}

/** A production {@link AssetSource} backed by the Fetch API. */
export function createFetchAssetSource(fetchFn: FetchLike = globalThis.fetch): AssetSource {
  return {
    async fetch(asset: ResolvedAsset): Promise<ArrayBuffer> {
      const res = await fetchFn(asset.url);
      if (!res.ok) {
        throw new Error(`asset fetch failed: ${asset.url} (HTTP ${res.status})`);
      }
      return res.arrayBuffer();
    },
  };
}

/** Outcome of a best-effort {@link AssetLoader.prefetch}. Never throws. */
export interface PrefetchOutcome {
  /** Models whose bytes are now cached, in input order. */
  loaded: string[];
  /** Models whose download failed (prefetch is speculative — these just retry on demand). */
  failed: { model: string; error: unknown }[];
}

/**
 * Loads and caches model bytes through an {@link AssetSource}, deduping so each
 * model is fetched at most once even under concurrent demand. Consumes the
 * `asset-pipeline` planner's output: `loader.prefetch(plan.prefetch)` warms the
 * next scene, `loader.load(asset)` fetches on demand at switch time.
 *
 * Phase 0 keeps everything it loads (no eviction); an LRU / byte-budget policy is
 * a later concern once scenes outgrow memory.
 */
export class AssetLoader {
  private readonly source: AssetSource;
  private readonly cache = new Map<string, ArrayBuffer>();
  private readonly inFlight = new Map<string, Promise<ArrayBuffer>>();

  constructor(source: AssetSource) {
    this.source = source;
  }

  /** Whether a model's bytes are already cached. */
  isLoaded(model: string): boolean {
    return this.cache.has(model);
  }

  /** The models currently held in cache, in insertion order. */
  loadedModels(): string[] {
    return [...this.cache.keys()];
  }

  /**
   * Get a model's bytes, fetching through the source only on a cold miss. A
   * second call for the same model — whether the first has resolved (cache hit)
   * or is still in flight (shared promise) — never triggers a second fetch. A
   * failed fetch is *not* cached: the in-flight entry is cleared so a later call
   * can retry. Errors propagate so the caller can box-fallback or withhold ready.
   */
  async load(asset: ResolvedAsset): Promise<ArrayBuffer> {
    const cached = this.cache.get(asset.model);
    if (cached !== undefined) return cached;

    const pending = this.inFlight.get(asset.model);
    if (pending !== undefined) return pending;

    const promise = this.source.fetch(asset).then(
      (bytes) => {
        this.cache.set(asset.model, bytes);
        this.inFlight.delete(asset.model);
        return bytes;
      },
      (err: unknown) => {
        this.inFlight.delete(asset.model);
        throw err;
      },
    );
    this.inFlight.set(asset.model, promise);
    return promise;
  }

  /**
   * Best-effort warm the cache for a prefetch plan. Loads every *unique* model
   * (deduped here too, though the planner already dedups), tolerating individual
   * failures: a speculative prefetch that can't reach the CDN must not reject the
   * whole batch — the missing model simply re-fetches on demand at switch time.
   */
  async prefetch(assets: Iterable<ResolvedAsset>): Promise<PrefetchOutcome> {
    const unique: ResolvedAsset[] = [];
    const seen = new Set<string>();
    for (const asset of assets) {
      if (seen.has(asset.model)) continue;
      seen.add(asset.model);
      unique.push(asset);
    }

    const outcomes = await Promise.allSettled(unique.map((asset) => this.load(asset)));

    const loaded: string[] = [];
    const failed: { model: string; error: unknown }[] = [];
    for (let i = 0; i < unique.length; i++) {
      const asset = unique[i];
      const outcome = outcomes[i];
      if (asset === undefined || outcome === undefined) continue;
      if (outcome.status === "fulfilled") loaded.push(asset.model);
      else failed.push({ model: asset.model, error: outcome.reason });
    }
    return { loaded, failed };
  }
}
