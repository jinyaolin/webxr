import { z } from "zod";

/**
 * Asset *variant selection* — the pure, headless-testable brain of the
 * compression pipeline (FR-AS*, spec §3.3 "資產壓縮/CDN/預載", a first-class concern
 * because player-perceived latency *includes* the download, so it ships alongside
 * the script engine rather than after it). A real pipeline ships each model in
 * several encodings: geometry compressed with Draco or meshopt, textures with
 * KTX2/Basis — and every encoding needs a matching runtime decoder. The decision
 * "given what THIS device can decode, fetch the smallest variant" is pure
 * arithmetic over a manifest, so it lives here: unit-testable with no engine, no
 * network, no clock, no I/O — the same seam philosophy as the rest of the asset
 * pipeline (plan headlessly, fetch + decode in a thin adapter).
 *
 * What stays *out* of here, deliberately: the offline compression itself
 * (gltf-transform / toktx / basisu, run once at upload time) and the runtime
 * decoders (Babylon's Draco / KTX2 plugins, configured behind the `XrSceneHost`
 * seam and probed against the live browser). Those *consume* a selected variant's
 * URL; this module only decides *which* URL — and the device-capability set it
 * decides against is gathered by a browser-side adapter, not here.
 */

/**
 * Runtime decoders a compressed encoding needs. A device must support EVERY
 * capability a variant requires to load it; a variant requiring none (raw glb,
 * baked-PNG textures) is universally loadable — the guaranteed fallback.
 */
export const ASSET_CAPABILITIES = ["draco", "meshopt", "ktx2", "basis"] as const;
export type AssetCapability = (typeof ASSET_CAPABILITIES)[number];
export const AssetCapabilitySchema = z.enum(ASSET_CAPABILITIES);

export const AssetVariantSchema = z.object({
  /** Where this encoding's bytes are fetched from — a CDN URL. */
  url: z.string().min(1),
  /**
   * Decoders this encoding needs at runtime; the device must support ALL of them
   * for the variant to be eligible. Omitted or empty = no decoder needed, so
   * always loadable (the raw fallback). Bounded to the known capability set so a
   * manifest can't smuggle an unrecognised requirement past the schema.
   */
  requires: z.array(AssetCapabilitySchema).optional(),
  /** Compressed download size in bytes, when known — drives "pick the smallest". */
  bytes: z.number().int().nonnegative().optional(),
  /** Subresource-integrity hash (e.g. "sha256-…") for content-addressed caching. */
  integrity: z.string().min(1).optional(),
});
export type AssetVariant = z.infer<typeof AssetVariantSchema>;

/** A variant's known byte size, or +Infinity when unknown (so known beats unknown). */
function sizeOf(variant: AssetVariant): number {
  return variant.bytes ?? Number.POSITIVE_INFINITY;
}

/**
 * Whether the device's capabilities cover everything the variant requires. A
 * variant with no `requires` (raw / baked) is loadable on any device.
 */
export function isVariantLoadable(
  variant: AssetVariant,
  capabilities: ReadonlySet<AssetCapability>,
): boolean {
  for (const need of variant.requires ?? []) {
    if (!capabilities.has(need)) return false;
  }
  return true;
}

/**
 * Pick the best variant a device can load: among those whose required decoders the
 * device supports, the one with the **smallest known `bytes`** — compression's
 * whole point is a smaller download, and a tiny mesh's raw glb can legitimately
 * beat its Draco encoding, so size (not "most compressed") is the right key. Ties,
 * and variants with unknown size, fall back to **declaration order**, so an author
 * who lists best-first keeps control; size, when known, always wins over an
 * unknown-size sibling. Returns `undefined` only when NO variant is loadable (the
 * list has no universally-loadable fallback); callers that always include a raw
 * variant therefore never see `undefined`.
 */
export function selectVariant(
  variants: readonly AssetVariant[],
  capabilities: Iterable<AssetCapability>,
): AssetVariant | undefined {
  const caps = capabilities instanceof Set ? capabilities : new Set(capabilities);
  let best: AssetVariant | undefined;
  for (const variant of variants) {
    if (!isVariantLoadable(variant, caps)) continue;
    // Strictly-smaller so ties keep the earlier (author-ordered) candidate.
    if (best === undefined || sizeOf(variant) < sizeOf(best)) best = variant;
  }
  return best;
}
