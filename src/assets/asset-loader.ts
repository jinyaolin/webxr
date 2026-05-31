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

/** The slice of `RequestInit` this seam forwards — just the SRI hash for now. */
export interface FetchInit {
  /** Subresource-integrity hash the browser verifies the bytes against. */
  integrity?: string;
}

/** The slice of the Fetch API this seam needs — keeps the source mockable. */
export type FetchLike = (
  url: string,
  init?: FetchInit,
) => Promise<{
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

/**
 * A production {@link AssetSource} backed by the Fetch API. When a resolved asset
 * carries an `integrity` hash it is forwarded as the request's `integrity`, so
 * the browser verifies the bytes against the SRI digest and rejects a tampered or
 * corrupt download — making the content-addressed `integrity` field load-bearing
 * rather than decorative. Assets without a hash fetch unconstrained.
 */
export function createFetchAssetSource(fetchFn: FetchLike = globalThis.fetch): AssetSource {
  return {
    async fetch(asset: ResolvedAsset): Promise<ArrayBuffer> {
      const res = await fetchFn(
        asset.url,
        asset.integrity !== undefined ? { integrity: asset.integrity } : undefined,
      );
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

/** Tuning for an {@link AssetLoader}. Omit for the default unbounded cache. */
export interface AssetLoaderOptions {
  /**
   * Soft cap on total cached bytes — `ArrayBuffer.byteLength`, the real in-memory
   * cost, *not* the optional compressed `bytes` download hint a `ResolvedAsset`
   * carries. Once a freshly loaded asset pushes the total past this, the
   * least-recently-used models are evicted until it fits again. Unbounded
   * (keep-everything) when omitted. A single asset larger than the whole budget is
   * kept anyway (the caller asked for it) — the cap is a target, never a refusal
   * to serve a requested load.
   */
  maxBytes?: number;
}

/**
 * Loads and caches model bytes through an {@link AssetSource}, deduping so each
 * model is fetched at most once even under concurrent demand. Consumes the
 * `asset-pipeline` planner's output: `loader.prefetch(plan.prefetch)` warms the
 * next scene, `loader.load(asset)` fetches on demand at switch time.
 *
 * **Bounded by an optional byte budget with LRU eviction** (see {@link
 * AssetLoaderOptions.maxBytes}). The cache holds real `ArrayBuffer`s, so on a
 * memory-constrained HMD (Quest 3) an unbounded keep-everything cache would grow
 * without limit across many scene switches. With a budget set, each fresh load
 * accounts its `byteLength` and evicts least-recently-used models until the total
 * fits — recency is the cache `Map`'s order, where a hit in {@link load} bumps the
 * model to most-recently-used, so the on-screen scene (re-touched as it builds /
 * re-skins) stays warm while stale earlier scenes are dropped first. The model
 * just stored is never the eviction victim, even if it alone exceeds the budget.
 * Omit the budget to keep the original unbounded behaviour (the existing tests
 * pass unchanged).
 */
export class AssetLoader {
  private readonly source: AssetSource;
  /** model → bytes, ordered least- to most-recently-used (front = next evicted). */
  private readonly cache = new Map<string, ArrayBuffer>();
  private readonly inFlight = new Map<string, Promise<ArrayBuffer>>();
  /** Soft cap on cached `byteLength`; `Infinity` when no budget was set. */
  private readonly maxBytes: number;
  /** Running sum of cached `byteLength`, kept in step with stores and evictions. */
  private totalBytes = 0;

  constructor(source: AssetSource, options?: AssetLoaderOptions) {
    this.source = source;
    this.maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY;
  }

  /** Whether a model's bytes are already cached. */
  isLoaded(model: string): boolean {
    return this.cache.has(model);
  }

  /** The models currently held in cache, least-recently-used first (eviction order). */
  loadedModels(): string[] {
    return [...this.cache.keys()];
  }

  /** Total bytes currently cached (`ArrayBuffer.byteLength` summed). */
  cachedBytes(): number {
    return this.totalBytes;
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
    if (cached !== undefined) {
      this.touch(asset.model); // a hit is a use — bump to most-recently-used
      return cached;
    }

    const pending = this.inFlight.get(asset.model);
    if (pending !== undefined) return pending;

    const promise = this.source.fetch(asset).then(
      (bytes) => {
        this.inFlight.delete(asset.model);
        this.store(asset.model, bytes);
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

  /** Re-insert an already-cached model at the most-recently-used (back) end. */
  private touch(model: string): void {
    const bytes = this.cache.get(model);
    if (bytes === undefined) return;
    this.cache.delete(model);
    this.cache.set(model, bytes);
  }

  /**
   * Cache freshly fetched bytes as most-recently-used, update the byte tally, and
   * evict least-recently-used models until the total fits the budget. The model
   * just stored is never evicted — if it alone exceeds the budget it is kept
   * anyway (a soft cap, not a refusal to serve a requested load). A no-op past the
   * budget check when unbounded (`maxBytes === Infinity`), so the default path is
   * unchanged.
   */
  private store(model: string, bytes: ArrayBuffer): void {
    const prior = this.cache.get(model);
    if (prior !== undefined) this.totalBytes -= prior.byteLength;
    this.cache.delete(model); // re-insert so the entry lands at the MRU end
    this.cache.set(model, bytes);
    this.totalBytes += bytes.byteLength;

    if (this.totalBytes <= this.maxBytes) return;
    for (const key of this.cache.keys()) {
      if (this.totalBytes <= this.maxBytes) break;
      if (key === model) continue; // protect the asset we just stored
      const evicted = this.cache.get(key);
      if (evicted === undefined) continue;
      this.cache.delete(key);
      this.totalBytes -= evicted.byteLength;
    }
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
