// Browser-side decoder-capability detection — the device-aware half of the
// asset-variant seam. The pure brain `src/assets/asset-variants.ts` answers
// "given THIS device's capabilities, which encoding is smallest-and-loadable";
// it takes `AssetCapability[]` as input but is deliberately blind to where they
// come from. This module is that input source: it probes the *real* browser +
// WebGL context and reports which decoders are actually wired and usable, so
// `resolveSceneAssets`/`planPrefetch` fetch the Draco/KTX2 variant only on
// devices that can decode it (and the raw glb/PNG everywhere else).
//
// It lives in web/ (not src/, not the barrel, not `npm run verify` coverage)
// because the detection reads live globals (`WebAssembly`, the GL context's
// compressed-texture extensions) — adapter territory. The decision logic is
// split out as the pure, deterministic `deriveAssetCapabilities` so the policy
// ("what does each signal imply") is unit-testable without a real GPU; the thin
// `detectAssetCapabilities` just gathers the live signals and delegates.
//
// **Honesty rule:** a capability is reported only when its decoder is genuinely
// wired (Draco self-hosted via configureGlbDecoders; meshopt + KTX2 auto-handled
// by the glTF loader via Babylon's CDN decoders — see glb-mesh-factory.ts) AND
// the device can actually use the result. Every capability we claim here has a
// matching manifest variant and a real decode path, so `selectVariant` never
// picks an encoding we can't decode.

import type { AssetCapability } from "../src/assets/asset-variants.js";

/**
 * The subset of Babylon's `EngineCapabilities` we read: which GPU-compressed
 * texture families the WebGL context exposes. Each is a truthy
 * `WEBGL_compressed_texture_*` extension object when supported, null/undefined
 * otherwise. Typed structurally (not as Babylon's class) so this module stays
 * decoupled from importing the engine — `view.engine.getCaps()` satisfies it.
 */
export interface GpuTextureCaps {
  astc?: unknown;
  etc2?: unknown;
  etc1?: unknown;
  s3tc?: unknown;
  bptc?: unknown;
  pvrtc?: unknown;
}

/** The raw device signals the capability policy is derived from. */
export interface CapabilitySignals {
  /**
   * WebAssembly is available, so the WASM decoders (Draco geometry, Basis/KTX2
   * texture transcoder) can run at all.
   */
  wasm: boolean;
  /**
   * The GPU exposes at least one compressed-texture family Basis can transcode a
   * KTX2 texture *into* (ASTC/ETC2/S3TC/BPTC/…). When false, fetching a KTX2
   * variant would only transcode to uncompressed RGBA8 — no VRAM win over the
   * raw PNG — so the policy declines to claim KTX2 and the raw variant is used.
   */
  gpuCompressedTexture: boolean;
}

/**
 * Pure decision: which decoder capabilities a device with these signals can
 * actually use. Deterministic and engine-free, so the policy is unit-testable.
 *
 * - `draco` + `meshopt` ⟸ WASM present. Both are the interchangeable GEOMETRY
 *   codecs and both decode in pure WASM with nothing GPU-specific needed: Draco
 *   is wired self-hosted in `configureGlbDecoders`, meshopt is auto-handled by
 *   Babylon's glTF loader (`MeshoptCompression.Default`, CDN decoder for now). A
 *   device with WebAssembly can decode either, so it claims both.
 * - `ktx2` + `basis` ⟸ WASM present **and** a GPU compressed-texture target
 *   exists. Both are claimed together because Babylon's KTX2 container is
 *   transcoded by the Basis Universal WASM transcoder — same decoder, so a
 *   device that can decode one can decode the other. Gated on the GPU target so
 *   we only prefer KTX2 when it yields a genuinely GPU-compressed texture.
 */
export function deriveAssetCapabilities(signals: CapabilitySignals): AssetCapability[] {
  const caps: AssetCapability[] = [];
  if (signals.wasm) caps.push("draco", "meshopt");
  if (signals.wasm && signals.gpuCompressedTexture) caps.push("ktx2", "basis");
  return caps;
}

/** True when the GL context exposes any GPU compressed-texture family. */
export function hasGpuCompressedTexture(caps: GpuTextureCaps): boolean {
  return Boolean(caps.astc || caps.etc2 || caps.etc1 || caps.s3tc || caps.bptc || caps.pvrtc);
}

/** True when the live JS environment has a usable WebAssembly implementation. */
export function hasWebAssembly(): boolean {
  return typeof WebAssembly === "object" && typeof WebAssembly.instantiate === "function";
}

/**
 * Detect the device's usable decoder capabilities from the live browser + the
 * Babylon engine's reported GPU caps. Thin by design: it only gathers the two
 * signals and hands them to {@link deriveAssetCapabilities}. Pass `view.engine`
 * (anything exposing `getCaps()` with the compressed-texture flags).
 */
export function detectAssetCapabilities(engine: { getCaps(): GpuTextureCaps }): AssetCapability[] {
  return deriveAssetCapabilities({
    wasm: hasWebAssembly(),
    gpuCompressedTexture: hasGpuCompressedTexture(engine.getCaps()),
  });
}
