import { describe, it, expect, vi } from "vitest";
import type { ResolvedAsset } from "./asset-pipeline.js";
import {
  AssetLoader,
  createFetchAssetSource,
  type AssetSource,
  type FetchLike,
} from "./asset-loader.js";

const floor: ResolvedAsset = { model: "floor.glb", url: "https://cdn/floor.glb", bytes: 1024 };
const door: ResolvedAsset = { model: "door.glb", url: "https://cdn/door.glb", integrity: "sha256-door" };
const relic: ResolvedAsset = { model: "relic.glb", url: "https://cdn/relic.glb" };

/**
 * A controllable {@link AssetSource}: counts fetches, can be set to defer
 * resolution (to probe in-flight dedup) and to fail specific models.
 */
class FakeSource implements AssetSource {
  readonly calls: string[] = [];
  readonly failOn = new Set<string>();
  /** When false, fetch returns a promise settled only via {@link settle}. */
  auto = true;
  private readonly deferred = new Map<string, (bytes: ArrayBuffer) => void>();

  private bytesFor(model: string): ArrayBuffer {
    return new Uint8Array([model.length]).buffer;
  }

  fetch(asset: ResolvedAsset): Promise<ArrayBuffer> {
    this.calls.push(asset.model);
    if (this.failOn.has(asset.model)) {
      return Promise.reject(new Error(`fetch failed: ${asset.model}`));
    }
    if (this.auto) return Promise.resolve(this.bytesFor(asset.model));
    return new Promise<ArrayBuffer>((resolve) => {
      this.deferred.set(asset.model, resolve);
    });
  }

  /** Resolve a deferred (auto=false) fetch for the given model. */
  settle(model: string): void {
    this.deferred.get(model)?.(this.bytesFor(model));
  }
}

describe("AssetLoader.load", () => {
  it("caches bytes and serves repeat loads without re-fetching", async () => {
    const source = new FakeSource();
    const loader = new AssetLoader(source);

    const first = await loader.load(door);
    const second = await loader.load(door);

    expect(second).toBe(first);
    expect(source.calls).toEqual(["door.glb"]);
    expect(loader.isLoaded("door.glb")).toBe(true);
    expect(loader.loadedModels()).toEqual(["door.glb"]);
  });

  it("dedups concurrent loads of the same model into a single fetch", async () => {
    const source = new FakeSource();
    source.auto = false;
    const loader = new AssetLoader(source);

    const a = loader.load(door);
    const b = loader.load(door);
    // Second call rides the in-flight promise — no second fetch dispatched.
    expect(source.calls).toEqual(["door.glb"]);

    source.settle("door.glb");
    const [ba, bb] = await Promise.all([a, b]);
    expect(ba).toBe(bb);
    expect(source.calls).toEqual(["door.glb"]);
  });

  it("propagates a fetch error and does not cache the failure", async () => {
    const source = new FakeSource();
    source.failOn.add("door.glb");
    const loader = new AssetLoader(source);

    await expect(loader.load(door)).rejects.toThrow("fetch failed: door.glb");
    expect(loader.isLoaded("door.glb")).toBe(false);
  });

  it("clears the in-flight entry on failure so a later call can retry", async () => {
    const source = new FakeSource();
    source.failOn.add("door.glb");
    const loader = new AssetLoader(source);

    await expect(loader.load(door)).rejects.toThrow();

    source.failOn.delete("door.glb");
    const bytes = await loader.load(door);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(loader.isLoaded("door.glb")).toBe(true);
    expect(source.calls).toEqual(["door.glb", "door.glb"]); // two attempts
  });

  it("loads distinct models independently, preserving cache order", async () => {
    const source = new FakeSource();
    const loader = new AssetLoader(source);

    await loader.load(floor);
    await loader.load(door);

    expect(loader.loadedModels()).toEqual(["floor.glb", "door.glb"]);
    expect(source.calls).toEqual(["floor.glb", "door.glb"]);
  });
});

describe("AssetLoader.prefetch", () => {
  it("warms every unique asset exactly once, in input order", async () => {
    const source = new FakeSource();
    const loader = new AssetLoader(source);

    const out = await loader.prefetch([floor, door, door, relic]); // door repeated

    expect(out.loaded).toEqual(["floor.glb", "door.glb", "relic.glb"]);
    expect(out.failed).toEqual([]);
    expect(source.calls).toEqual(["floor.glb", "door.glb", "relic.glb"]); // door fetched once
  });

  it("collects failures without rejecting the batch", async () => {
    const source = new FakeSource();
    source.failOn.add("relic.glb");
    const loader = new AssetLoader(source);

    const out = await loader.prefetch([floor, relic]);

    expect(out.loaded).toEqual(["floor.glb"]);
    expect(out.failed.map((f) => f.model)).toEqual(["relic.glb"]);
    expect((out.failed[0]?.error as Error).message).toContain("relic.glb");
    expect(loader.isLoaded("floor.glb")).toBe(true);
    expect(loader.isLoaded("relic.glb")).toBe(false);
  });

  it("skips a model the cache already holds", async () => {
    const source = new FakeSource();
    const loader = new AssetLoader(source);

    await loader.load(door);
    const out = await loader.prefetch([door, relic]);

    expect(out.loaded).toEqual(["door.glb", "relic.glb"]);
    expect(source.calls).toEqual(["door.glb", "relic.glb"]); // door not re-fetched
  });

  it("returns an empty outcome for an empty plan", async () => {
    const loader = new AssetLoader(new FakeSource());
    expect(await loader.prefetch([])).toEqual({ loaded: [], failed: [] });
  });
});

describe("AssetLoader byte-budget LRU eviction", () => {
  /** A source returning ArrayBuffers of a controllable per-model byteLength. */
  class SizedSource implements AssetSource {
    readonly calls: string[] = [];
    constructor(private readonly sizes: Record<string, number>) {}
    fetch(asset: ResolvedAsset): Promise<ArrayBuffer> {
      this.calls.push(asset.model);
      return Promise.resolve(new ArrayBuffer(this.sizes[asset.model] ?? 1));
    }
  }
  const asset = (model: string): ResolvedAsset => ({ model, url: `https://cdn/${model}` });

  it("keeps everything and tracks bytes when no budget is set (default unchanged)", async () => {
    const source = new SizedSource({ a: 100, b: 100, c: 100 });
    const loader = new AssetLoader(source);

    await loader.load(asset("a"));
    await loader.load(asset("b"));
    await loader.load(asset("c"));

    expect(loader.loadedModels()).toEqual(["a", "b", "c"]); // nothing evicted
    expect(loader.cachedBytes()).toBe(300);
  });

  it("evicts the least-recently-used model when a fresh load exceeds the budget", async () => {
    const source = new SizedSource({ a: 100, b: 100, c: 100 });
    const loader = new AssetLoader(source, { maxBytes: 250 });

    await loader.load(asset("a"));
    await loader.load(asset("b"));
    await loader.load(asset("c")); // 300 > 250 → evict the oldest, a

    expect(loader.loadedModels()).toEqual(["b", "c"]);
    expect(loader.isLoaded("a")).toBe(false);
    expect(loader.cachedBytes()).toBe(200);
    expect(source.calls).toEqual(["a", "b", "c"]);
  });

  it("re-fetches an evicted model on a later load (eviction is not a permanent failure)", async () => {
    const source = new SizedSource({ a: 100, b: 100, c: 100 });
    const loader = new AssetLoader(source, { maxBytes: 250 });

    await loader.load(asset("a"));
    await loader.load(asset("b"));
    await loader.load(asset("c")); // evicts a
    await loader.load(asset("a")); // cold again → evicts b (now the LRU)

    expect(loader.isLoaded("a")).toBe(true);
    expect(loader.isLoaded("b")).toBe(false);
    expect(loader.loadedModels()).toEqual(["c", "a"]);
    expect(source.calls).toEqual(["a", "b", "c", "a"]); // a fetched twice
  });

  it("a cache hit rescues a model from eviction (LRU recency, not insertion order)", async () => {
    const source = new SizedSource({ a: 100, b: 100, c: 100 });
    const loader = new AssetLoader(source, { maxBytes: 250 });

    await loader.load(asset("a"));
    await loader.load(asset("b"));
    await loader.load(asset("a")); // hit → a becomes most-recently-used
    await loader.load(asset("c")); // 300 > 250 → evict the LRU, now b (not a)

    expect(loader.isLoaded("a")).toBe(true); // rescued by the hit
    expect(loader.isLoaded("b")).toBe(false);
    expect(loader.loadedModels()).toEqual(["a", "c"]);
    expect(source.calls).toEqual(["a", "b", "c"]); // the hit did not re-fetch a
  });

  it("evicts as many LRU models as needed to fit a large fresh load", async () => {
    const source = new SizedSource({ a: 100, b: 100, c: 100, big: 250 });
    const loader = new AssetLoader(source, { maxBytes: 300 });

    await loader.load(asset("a"));
    await loader.load(asset("b"));
    await loader.load(asset("c")); // [a,b,c] = 300, exactly at budget
    await loader.load(asset("big")); // +250 → evict a, then b, then c until it fits

    expect(loader.loadedModels()).toEqual(["big"]);
    expect(loader.cachedBytes()).toBe(250);
    expect(loader.isLoaded("a")).toBe(false);
    expect(loader.isLoaded("b")).toBe(false);
    expect(loader.isLoaded("c")).toBe(false);
  });

  it("retains a single asset larger than the whole budget (soft cap, never refuses a load)", async () => {
    const source = new SizedSource({ small: 50, huge: 500 });
    const loader = new AssetLoader(source, { maxBytes: 100 });

    const small = await loader.load(asset("small"));
    const huge = await loader.load(asset("huge")); // 500 alone busts the 100 budget

    expect(small.byteLength).toBe(50);
    expect(huge.byteLength).toBe(500);
    // The just-loaded asset is kept regardless; the older small one is evicted to
    // make what room it can — but the load is still served, never refused.
    expect(loader.loadedModels()).toEqual(["huge"]);
    expect(loader.isLoaded("small")).toBe(false);
    expect(loader.cachedBytes()).toBe(500);
  });

  it("honours the budget during a prefetch batch, keeping the most-recently warmed", async () => {
    const source = new SizedSource({ a: 100, b: 100, c: 100 });
    const loader = new AssetLoader(source, { maxBytes: 250 });

    const out = await loader.prefetch([asset("a"), asset("b"), asset("c")]);

    expect(out.loaded).toEqual(["a", "b", "c"]); // all three fetched ok...
    // ...but only two fit the budget; the last warmed (c) is safe, the oldest dropped.
    expect(loader.cachedBytes()).toBe(200);
    expect(loader.loadedModels().length).toBe(2);
    expect(loader.isLoaded("c")).toBe(true);
  });
});

describe("createFetchAssetSource", () => {
  it("fetches the asset's url and returns its bytes", async () => {
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const fetchFn = vi.fn<FetchLike>(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => buffer,
    }));
    const source = createFetchAssetSource(fetchFn);

    const bytes = await source.fetch(door);

    expect(fetchFn).toHaveBeenCalledWith("https://cdn/door.glb", { integrity: "sha256-door" });
    expect(bytes).toBe(buffer);
  });

  it("forwards the asset's integrity hash as the request's SRI (load-bearing)", async () => {
    const fetchFn = vi.fn<FetchLike>(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(0),
    }));
    await createFetchAssetSource(fetchFn).fetch(door);
    // door carries integrity: "sha256-door" — it must reach the browser so the
    // bytes are verified against the digest, not silently dropped.
    expect(fetchFn).toHaveBeenCalledWith("https://cdn/door.glb", { integrity: "sha256-door" });
  });

  it("omits the init arg entirely for an asset without an integrity hash", async () => {
    const fetchFn = vi.fn<FetchLike>(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(0),
    }));
    await createFetchAssetSource(fetchFn).fetch(relic); // relic has no integrity
    expect(fetchFn).toHaveBeenCalledWith("https://cdn/relic.glb", undefined);
  });

  it("throws with the status on a non-ok response", async () => {
    const fetchFn = vi.fn<FetchLike>(async () => ({
      ok: false,
      status: 404,
      arrayBuffer: async () => new ArrayBuffer(0),
    }));
    const source = createFetchAssetSource(fetchFn);

    await expect(source.fetch(door)).rejects.toThrow(/404/);
  });

  it("drives an AssetLoader end to end", async () => {
    const buffer = new Uint8Array([9]).buffer;
    const fetchFn = vi.fn<FetchLike>(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => buffer,
    }));
    const loader = new AssetLoader(createFetchAssetSource(fetchFn));

    await loader.load(floor);
    await loader.load(floor); // cached — no second fetch

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(loader.isLoaded("floor.glb")).toBe(true);
  });
});
