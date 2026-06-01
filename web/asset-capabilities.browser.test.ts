import { describe, it, expect } from "vitest";
import { SceneView } from "./scene-view.js";
import {
  deriveAssetCapabilities,
  detectAssetCapabilities,
  hasGpuCompressedTexture,
  hasWebAssembly,
} from "./asset-capabilities.js";

/**
 * Browser-side decoder-capability detection, the device-aware input to the
 * variant-selection brain. Two halves, two test styles:
 *   - `deriveAssetCapabilities` / `hasGpuCompressedTexture` are PURE policy, so
 *     they're pinned by deterministic truth tables (no browser needed, but they
 *     ride along in the browser project since the module imports an engine type).
 *   - `detectAssetCapabilities` / `hasWebAssembly` read the LIVE environment, so
 *     they're asserted against the real (SwiftShader) Chromium + a real Babylon
 *     engine — exactly what a headless node test can't do.
 */

function makeCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  document.body.appendChild(canvas);
  return canvas;
}

describe("deriveAssetCapabilities (pure policy)", () => {
  it("claims nothing without WebAssembly, even with a GPU compressed-texture target", () => {
    expect(deriveAssetCapabilities({ wasm: false, gpuCompressedTexture: false })).toEqual([]);
    // No WASM → no geometry codecs (Draco/meshopt) AND no Basis/KTX2 transcoder,
    // regardless of the GPU.
    expect(deriveAssetCapabilities({ wasm: false, gpuCompressedTexture: true })).toEqual([]);
  });

  it("claims the geometry codecs (draco + meshopt) when WASM is present but the GPU has no compressed-texture family", () => {
    // Draco and meshopt are both pure-WASM geometry codecs; KTX2/Basis is withheld
    // so we fetch the raw PNG instead of transcoding to uncompressed RGBA8 for no
    // VRAM win.
    expect(deriveAssetCapabilities({ wasm: true, gpuCompressedTexture: false })).toEqual([
      "draco",
      "meshopt",
    ]);
  });

  it("claims geometry (draco + meshopt) + texture (ktx2 + basis) when WASM and a GPU compressed-texture family are both present", () => {
    expect(deriveAssetCapabilities({ wasm: true, gpuCompressedTexture: true })).toEqual([
      "draco",
      "meshopt",
      "ktx2",
      "basis",
    ]);
  });

  it("claims meshopt exactly when WASM is present — it's a pure-WASM geometry codec, GPU-independent", () => {
    // meshopt rides on WebAssembly alone (no GPU gate), same as Draco: present iff
    // WASM, regardless of the compressed-texture target.
    expect(deriveAssetCapabilities({ wasm: false, gpuCompressedTexture: false })).not.toContain(
      "meshopt",
    );
    expect(deriveAssetCapabilities({ wasm: false, gpuCompressedTexture: true })).not.toContain(
      "meshopt",
    );
    expect(deriveAssetCapabilities({ wasm: true, gpuCompressedTexture: false })).toContain("meshopt");
    expect(deriveAssetCapabilities({ wasm: true, gpuCompressedTexture: true })).toContain("meshopt");
  });
});

describe("hasGpuCompressedTexture (pure)", () => {
  it("is false when no compressed-texture family is exposed", () => {
    expect(hasGpuCompressedTexture({})).toBe(false);
    expect(
      hasGpuCompressedTexture({
        astc: null,
        etc2: undefined,
        etc1: null,
        s3tc: null,
        bptc: undefined,
        pvrtc: null,
      }),
    ).toBe(false);
  });

  it("is true when any single family is present", () => {
    expect(hasGpuCompressedTexture({ astc: {} })).toBe(true);
    expect(hasGpuCompressedTexture({ etc2: {} })).toBe(true);
    expect(hasGpuCompressedTexture({ etc1: {} })).toBe(true);
    expect(hasGpuCompressedTexture({ s3tc: {} })).toBe(true);
    expect(hasGpuCompressedTexture({ bptc: {} })).toBe(true);
    expect(hasGpuCompressedTexture({ pvrtc: {} })).toBe(true);
  });
});

describe("detectAssetCapabilities (live environment)", () => {
  it("sees WebAssembly in Chromium", () => {
    expect(hasWebAssembly()).toBe(true);
  });

  it("delegates to the policy using the engine's reported GPU caps", () => {
    // Fake engine: WASM is real (Chromium), the GPU caps are controlled here so the
    // delegation is asserted deterministically without depending on SwiftShader's
    // (variable) compressed-texture support.
    expect(detectAssetCapabilities({ getCaps: () => ({}) })).toEqual(["draco", "meshopt"]);
    expect(detectAssetCapabilities({ getCaps: () => ({ astc: {} }) })).toEqual([
      "draco",
      "meshopt",
      "ktx2",
      "basis",
    ]);
  });

  it("detects the pure-WASM geometry codecs (draco + meshopt) against a real Babylon WebGL engine", () => {
    const view = new SceneView(makeCanvas());
    try {
      // WebAssembly is always present in Chromium, so the real engine path must
      // surface BOTH pure-WASM geometry codecs (they're GPU-independent). KTX2/Basis
      // is intentionally NOT asserted: SwiftShader's compressed-texture support
      // varies, and the policy's GPU gate is already pinned deterministically above.
      const caps = detectAssetCapabilities(view.engine);
      expect(caps).toContain("draco");
      expect(caps).toContain("meshopt");
    } finally {
      view.dispose();
    }
  });
});
