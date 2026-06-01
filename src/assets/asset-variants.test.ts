import { describe, expect, it } from "vitest";
import {
  ASSET_CAPABILITIES,
  AssetVariantSchema,
  isVariantLoadable,
  selectVariant,
  type AssetCapability,
  type AssetVariant,
} from "./asset-variants.js";

/** A raw (decoder-free) glb variant — the universally-loadable fallback. */
const raw = (bytes?: number): AssetVariant =>
  bytes === undefined ? { url: "raw.glb" } : { url: "raw.glb", bytes };

describe("AssetVariantSchema", () => {
  it("accepts a bare url (raw fallback, no requires/bytes/integrity)", () => {
    const parsed = AssetVariantSchema.parse({ url: "door.glb" });
    expect(parsed).toEqual({ url: "door.glb" });
  });

  it("accepts known capabilities in requires", () => {
    const parsed = AssetVariantSchema.parse({
      url: "door.draco.glb",
      requires: ["draco"],
      bytes: 1024,
      integrity: "sha256-abc",
    });
    expect(parsed.requires).toEqual(["draco"]);
  });

  it("rejects an unrecognised capability (manifest can't smuggle one past the schema)", () => {
    expect(() => AssetVariantSchema.parse({ url: "x.glb", requires: ["gzip"] })).toThrow();
  });

  it("rejects an empty url", () => {
    expect(() => AssetVariantSchema.parse({ url: "" })).toThrow();
  });

  it("rejects negative or non-integer bytes", () => {
    expect(() => AssetVariantSchema.parse({ url: "x.glb", bytes: -1 })).toThrow();
    expect(() => AssetVariantSchema.parse({ url: "x.glb", bytes: 1.5 })).toThrow();
  });

  it("enumerates exactly the four known capabilities", () => {
    expect([...ASSET_CAPABILITIES]).toEqual(["draco", "meshopt", "ktx2", "basis"]);
  });
});

describe("isVariantLoadable", () => {
  it("a no-requires variant is loadable on any device (even with no capabilities)", () => {
    expect(isVariantLoadable({ url: "raw.glb" }, new Set())).toBe(true);
    expect(isVariantLoadable({ url: "raw.glb", requires: [] }, new Set())).toBe(true);
  });

  it("requires ALL declared capabilities, not just one", () => {
    const variant: AssetVariant = { url: "x.glb", requires: ["draco", "ktx2"] };
    expect(isVariantLoadable(variant, new Set<AssetCapability>(["draco"]))).toBe(false);
    expect(isVariantLoadable(variant, new Set<AssetCapability>(["draco", "ktx2"]))).toBe(true);
  });

  it("extra device capabilities beyond what's required are fine", () => {
    const variant: AssetVariant = { url: "x.glb", requires: ["draco"] };
    expect(
      isVariantLoadable(variant, new Set<AssetCapability>(["draco", "ktx2", "basis"])),
    ).toBe(true);
  });
});

describe("selectVariant", () => {
  it("returns undefined for an empty list", () => {
    expect(selectVariant([], ["draco"])).toBeUndefined();
  });

  it("a device with no capabilities gets the raw fallback, never a compressed variant", () => {
    const variants: AssetVariant[] = [
      { url: "door.draco.glb", requires: ["draco"], bytes: 100 },
      raw(900),
    ];
    expect(selectVariant(variants, [])).toEqual(raw(900));
  });

  it("returns undefined when nothing is loadable (no raw fallback present)", () => {
    const variants: AssetVariant[] = [
      { url: "a.glb", requires: ["draco"], bytes: 100 },
      { url: "b.glb", requires: ["meshopt"], bytes: 80 },
    ];
    expect(selectVariant(variants, [])).toBeUndefined();
  });

  it("picks the smallest among the variants the device can decode", () => {
    const variants: AssetVariant[] = [
      raw(1000),
      { url: "door.meshopt.glb", requires: ["meshopt"], bytes: 400 },
      { url: "door.draco.glb", requires: ["draco"], bytes: 250 },
    ];
    expect(selectVariant(variants, ["draco", "meshopt"])?.url).toBe("door.draco.glb");
  });

  it("skips a variant whose decoder the device lacks, choosing the next smallest eligible", () => {
    const variants: AssetVariant[] = [
      raw(1000),
      { url: "door.draco.glb", requires: ["draco"], bytes: 250 },
      { url: "door.meshopt.glb", requires: ["meshopt"], bytes: 400 },
    ];
    // No draco support → the 250-byte draco is skipped despite being smallest.
    expect(selectVariant(variants, ["meshopt"])?.url).toBe("door.meshopt.glb");
  });

  it("prefers a raw variant when it is genuinely the smallest (tiny mesh)", () => {
    const variants: AssetVariant[] = [
      raw(80),
      { url: "tiny.draco.glb", requires: ["draco"], bytes: 120 },
    ];
    expect(selectVariant(variants, ["draco"])?.url).toBe("raw.glb");
  });

  it("breaks ties (and unknown sizes) by declaration order — author lists best-first", () => {
    const variants: AssetVariant[] = [
      { url: "first.glb", requires: ["draco"] },
      { url: "second.glb", requires: ["draco"] },
    ];
    expect(selectVariant(variants, ["draco"])?.url).toBe("first.glb");
  });

  it("a known size always beats an unknown-size sibling", () => {
    const variants: AssetVariant[] = [
      { url: "unknown.glb", requires: ["draco"] },
      { url: "known.glb", requires: ["draco"], bytes: 5000 },
    ];
    expect(selectVariant(variants, ["draco"])?.url).toBe("known.glb");
  });

  it("requires ALL of a multi-decoder variant's capabilities", () => {
    const variants: AssetVariant[] = [
      { url: "door.draco.ktx2.glb", requires: ["draco", "ktx2"], bytes: 150 },
      raw(900),
    ];
    // Has draco but not ktx2 → the combined variant is ineligible → raw.
    expect(selectVariant(variants, ["draco"])?.url).toBe("raw.glb");
    // Both decoders present → the combined variant wins on size.
    expect(selectVariant(variants, ["draco", "ktx2"])?.url).toBe("door.draco.ktx2.glb");
  });

  it("accepts an array of capabilities, not only a Set", () => {
    const variants: AssetVariant[] = [
      raw(1000),
      { url: "c.glb", requires: ["ktx2"], bytes: 300 },
    ];
    const caps: AssetCapability[] = ["ktx2"];
    expect(selectVariant(variants, caps)?.url).toBe("c.glb");
  });
});
