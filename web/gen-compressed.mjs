// Dev-only generator for REAL compressed glb variants — the assets that
// actually exercise the device-capability-aware variant selection brain
// (`src/assets/asset-variants.ts`) end-to-end on device. The cube placeholders
// in gen-models.mjs are far too small for Draco to ever beat raw (Draco has a
// fixed header cost, so a 24-vertex cube compresses *larger*), which means
// `selectVariant` would always pick raw and the decoder path would never run.
//
// So this generates HIGH-POLY meshes (~4.7k vertices) where geometry compression
// genuinely wins on size, in the two competing geometry encodings, plus a textured
// quad for the texture encoding:
//   - models/relic.glb        — raw glb (universally loadable, the fallback)
//   - models/relic.draco.glb  — KHR_draco_mesh_compression (needs a `draco` decoder)
//   - models/idol.glb         — raw glb (universally loadable, the fallback)
//   - models/idol.meshopt.glb — EXT_meshopt_compression (needs a `meshopt` decoder)
//   - models/mural.glb        — raw PNG-textured glb (universally loadable)
//   - models/mural.ktx2.glb   — KHR_texture_basisu, KTX2/ETC1S (needs a `ktx2` decoder)
// The manifest declares each compressed variant's `requires`; on a device whose
// detected capabilities include that decoder (see web/asset-capabilities.ts +
// web/glb-mesh-factory.ts), `selectVariant` picks the smaller encoding and Babylon
// decompresses it. Draco and meshopt are the two interchangeable GEOMETRY codecs —
// the relic exercises Draco, the idol exercises meshopt — so the pipeline proves
// both geometry paths, not just one.
//
// It ALSO copies Babylon's *version-matched* browser Draco decoder files out of
// node_modules into web/draco/, so the decoder is fully self-hosted (offline,
// same Draco build as the wrapper — no CDN, no version-skew between wrapper and
// wasm). configureGlbDecoders() points DracoCompression.Configuration at them.
// (The meshopt + KTX2 runtime decoders currently load from Babylon's CDN; the
// glTF loader auto-handles EXT_meshopt_compression via MeshoptCompression.Default,
// so meshopt needs no configureGlbDecoders wiring — just the side-effect loader
// import — exactly like the KTX2 CDN-first path.)
//
// Run:  npm run gen:models   (chains gen-models.mjs then this; output committed)

import { writeFileSync, readFileSync, mkdirSync, copyFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import zlib from "node:zlib";
import { Document, NodeIO } from "@gltf-transform/core";
import {
  KHRDracoMeshCompression,
  KHRTextureBasisu,
  EXTMeshoptCompression,
} from "@gltf-transform/extensions";
import { draco, meshopt } from "@gltf-transform/functions";
import draco3d from "draco3dgltf";
import { MeshoptEncoder } from "meshoptimizer";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "models");
mkdirSync(outDir, { recursive: true });

// --- Zero-dependency PNG encoder ---------------------------------------------
// The raw glb fallback must embed a glTF-valid image (PNG/JPEG — TGA is NOT a
// valid glTF mimeType even though basisu reads it), and basisu needs a PNG to
// encode. `sharp` isn't a direct dependency, but Node's zlib gives us everything
// to hand-roll a truecolor PNG: deflate the filtered scanlines, frame each chunk
// with a length + CRC-32 (zlib.crc32, Node ≥ 22). Tiny, deterministic, no deps.
function encodePNG(width, height, rgb /* Buffer, width*height*3, 8-bit RGB */) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  // ihdr[10..12] = 0: deflate / adaptive filtering / no interlace
  const rowBytes = width * 3;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (rowBytes + 1)] = 0; // per-scanline filter type: none
    rgb.copy(raw, y * (rowBytes + 1) + 1, y * rowBytes, y * rowBytes + rowBytes);
  }
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- High-poly uv sphere (radius 0.5 → unit diameter, like the cube, so the
// scene's per-entity transform shapes it identically) -------------------------
const SEGMENTS = 96; // longitude divisions
const RINGS = 48; // latitude divisions
const RADIUS = 0.5;

const positions = [];
const normals = [];
const indices = [];
for (let i = 0; i <= RINGS; i++) {
  const theta = (i / RINGS) * Math.PI;
  const sinT = Math.sin(theta);
  const cosT = Math.cos(theta);
  for (let j = 0; j <= SEGMENTS; j++) {
    const phi = (j / SEGMENTS) * 2 * Math.PI;
    const x = sinT * Math.cos(phi);
    const y = cosT;
    const z = sinT * Math.sin(phi);
    positions.push(x * RADIUS, y * RADIUS, z * RADIUS);
    normals.push(x, y, z); // unit sphere position == outward normal
  }
}
const stride = SEGMENTS + 1;
for (let i = 0; i < RINGS; i++) {
  for (let j = 0; j < SEGMENTS; j++) {
    const a = i * stride + j;
    const b = a + stride;
    indices.push(a, b, a + 1, a + 1, b, b + 1);
  }
}
const vertexCount = positions.length / 3; // (RINGS+1)*(SEGMENTS+1) = 4753, < 65535
if (vertexCount > 65535) throw new Error("vertex count exceeds Uint16 index range");

// --- Build a glTF Document with gltf-transform --------------------------------
const doc = new Document();
const buffer = doc.createBuffer();
const position = doc
  .createAccessor()
  .setType("VEC3")
  .setArray(new Float32Array(positions))
  .setBuffer(buffer);
const normal = doc
  .createAccessor()
  .setType("VEC3")
  .setArray(new Float32Array(normals))
  .setBuffer(buffer);
const index = doc
  .createAccessor()
  .setType("SCALAR")
  .setArray(new Uint16Array(indices))
  .setBuffer(buffer);
const material = doc
  .createMaterial("relic")
  .setBaseColorFactor([0.88, 0.72, 0.22, 1]) // gold, matching the old cube relic
  .setMetallicFactor(0.05)
  .setRoughnessFactor(0.75)
  .setDoubleSided(true);
const prim = doc
  .createPrimitive()
  .setAttribute("POSITION", position)
  .setAttribute("NORMAL", normal)
  .setIndices(index)
  .setMaterial(material);
const mesh = doc.createMesh("relic").addPrimitive(prim);
const node = doc.createNode("relic").setMesh(mesh);
doc.createScene().addChild(node);

// One IO that knows the Draco extension + en/decoder. Writing a document that
// doesn't USE the extension yields a plain glb; applying draco() then writing
// yields the compressed one.
const io = new NodeIO().registerExtensions([KHRDracoMeshCompression]).registerDependencies({
  "draco3d.decoder": await draco3d.createDecoderModule(),
  "draco3d.encoder": await draco3d.createEncoderModule(),
});

// Raw first (before the in-place draco transform mutates the document).
const rawPath = join(outDir, "relic.glb");
writeFileSync(rawPath, await io.writeBinary(doc));

await doc.transform(draco());
const dracoPath = join(outDir, "relic.draco.glb");
writeFileSync(dracoPath, await io.writeBinary(doc));

const rawBytes = statSync(rawPath).size;
const dracoBytes = statSync(dracoPath).size;
console.log(`wrote models/relic.glb        (${rawBytes} bytes, ${vertexCount} verts, raw)`);
console.log(
  `wrote models/relic.draco.glb  (${dracoBytes} bytes, ${(
    (dracoBytes / rawBytes) *
    100
  ).toFixed(1)}% of raw — Draco)`,
);

// --- Textured mural panel: the KTX2/Basis (texture) counterpart to the Draco
// (geometry) relic above ------------------------------------------------------
// A unit quad with UVs + a base-color texture, authored in two encodings:
//   - models/mural.glb       — raw PNG-textured glb (universally loadable)
//   - models/mural.ktx2.glb  — KHR_texture_basisu, texture supercompressed to
//                              KTX2/ETC1S (needs a `ktx2` decoder)
// The manifest declares the ktx2 variant `requires: ["ktx2"]`; on a device whose
// detected capabilities include "ktx2" (WebAssembly + a GPU compressed-texture
// target — see web/asset-capabilities.ts), `selectVariant` picks the smaller KTX2
// encoding and Babylon's KTX2 container loader transcodes it to a GPU-compressed
// texture. The KTX2 bytes are produced offline by `basisu` (brew basis_universal)
// — the upload-time encoder the spec names; its output is committed, so a fresh
// checkout needs basisu only to regenerate.

// 1) A detailed 512² procedural texture. Enough entropy that ETC1S genuinely
//    beats PNG: a flat checker compresses tiny in BOTH, so KTX2 wouldn't win and
//    `selectVariant` would pick raw, never exercising the decoder. Smooth colour
//    bands (cheap for ETC1S' fixed rate) crossed with a high-frequency checker
//    (expensive for PNG's per-row deflate) make the KTX2 encoding clearly smaller.
const TEX = 512;
const texRGB = Buffer.alloc(TEX * TEX * 3);
for (let y = 0; y < TEX; y++) {
  for (let x = 0; x < TEX; x++) {
    const i = (y * TEX + x) * 3;
    const checker = ((x >> 4) + (y >> 4)) & 1; // 16px high-frequency tiles
    texRGB[i] = Math.round(128 + 127 * Math.sin(x * 0.05) * Math.cos(y * 0.03)); // R bands
    texRGB[i + 1] = Math.round(128 + 127 * Math.sin((x + y) * 0.04)); // G diagonal
    texRGB[i + 2] = checker ? 0x22 : Math.round(128 + 127 * Math.sin(y * 0.06)); // B checker∩bands
  }
}
const muralPng = encodePNG(TEX, TEX, texRGB);

// 2) basisu PNG → KTX2 (ETC1S + BASISLZ supercompression). basisu is a CLI, so
//    round-trip through temp files; the bytes are read back to embed in the glb.
const tmpPng = join(tmpdir(), "mural-src.png");
const tmpKtx2 = join(tmpdir(), "mural-src.ktx2");
writeFileSync(tmpPng, muralPng);
try {
  // -ktx2 → KTX2 container; default codec is ETC1S/BASISLZ (max compression).
  execFileSync("basisu", ["-ktx2", tmpPng, "-output_file", tmpKtx2], { stdio: "pipe" });
} catch (err) {
  throw new Error(
    "basisu failed — is it installed? (`brew install basis_universal`). " +
      (err && err.message ? err.message : String(err)),
  );
}
const muralKtx2 = readFileSync(tmpKtx2);

// 3) A unit quad in the XY plane, +Z normal, UV-mapped, textured. Same unit
//    footprint as the cube/sphere so the scene's per-entity transform shapes it.
const mdoc = new Document();
const mbuf = mdoc.createBuffer();
const mPos = mdoc
  .createAccessor()
  .setType("VEC3")
  .setArray(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]))
  .setBuffer(mbuf);
const mNrm = mdoc
  .createAccessor()
  .setType("VEC3")
  .setArray(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]))
  .setBuffer(mbuf);
const mUV = mdoc
  .createAccessor()
  .setType("VEC2")
  .setArray(new Float32Array([0, 1, 1, 1, 1, 0, 0, 0])) // glTF UV origin = top-left
  .setBuffer(mbuf);
const mIdx = mdoc
  .createAccessor()
  .setType("SCALAR")
  .setArray(new Uint16Array([0, 1, 2, 0, 2, 3]))
  .setBuffer(mbuf);
const mtex = mdoc.createTexture("mural").setImage(muralPng).setMimeType("image/png");
const mmat = mdoc
  .createMaterial("mural")
  .setBaseColorFactor([1, 1, 1, 1]) // white: the texture supplies all colour
  .setMetallicFactor(0)
  .setRoughnessFactor(0.9)
  .setDoubleSided(true);
mmat.setBaseColorTexture(mtex);
const mprim = mdoc
  .createPrimitive()
  .setAttribute("POSITION", mPos)
  .setAttribute("NORMAL", mNrm)
  .setAttribute("TEXCOORD_0", mUV)
  .setIndices(mIdx)
  .setMaterial(mmat);
mdoc.createScene().addChild(mdoc.createNode("mural").setMesh(mdoc.createMesh("mural").addPrimitive(mprim)));

const mio = new NodeIO().registerExtensions([KHRTextureBasisu]);

// Raw PNG variant first (before swapping the texture bytes to KTX2 below).
const muralRawPath = join(outDir, "mural.glb");
writeFileSync(muralRawPath, await mio.writeBinary(mdoc));

// KTX2 variant: enable KHR_texture_basisu, swap the image to the KTX2 bytes. The
// writer emits the extension for any texture whose mimeType is image/ktx2.
mdoc.createExtension(KHRTextureBasisu).setRequired(true);
mtex.setImage(muralKtx2).setMimeType("image/ktx2");
const muralKtx2Path = join(outDir, "mural.ktx2.glb");
writeFileSync(muralKtx2Path, await mio.writeBinary(mdoc));

const muralRawBytes = statSync(muralRawPath).size;
const muralKtx2Bytes = statSync(muralKtx2Path).size;
console.log(`wrote models/mural.glb        (${muralRawBytes} bytes, raw PNG texture)`);
console.log(
  `wrote models/mural.ktx2.glb   (${muralKtx2Bytes} bytes, ${(
    (muralKtx2Bytes / muralRawBytes) *
    100
  ).toFixed(1)}% of raw — KTX2/ETC1S)`,
);
if (muralKtx2Bytes >= muralRawBytes) {
  console.warn(
    "WARNING: KTX2 variant is not smaller than raw — selectVariant would pick raw and the " +
      "KTX2 decoder path wouldn't be exercised. Increase texture entropy/size.",
  );
}

// --- meshopt idol torus: the OTHER geometry codec, the meshopt counterpart to
// the Draco relic above -------------------------------------------------------
// Draco and meshopt are the two interchangeable geometry-compression encodings a
// glb can carry; the relic exercises Draco, this exercises meshopt, so the
// pipeline proves BOTH geometry decoder paths. A high-poly torus (~4.7k verts,
// distinct in SHAPE from the sphere relic so the two are visually unmistakable),
// authored in two encodings:
//   - models/idol.glb         — raw glb (universally loadable, the fallback)
//   - models/idol.meshopt.glb — EXT_meshopt_compression (needs a `meshopt` decoder)
// The manifest declares the meshopt variant `requires: ["meshopt"]`; on a device
// whose detected capabilities include "meshopt" (WebAssembly present — meshopt's
// decoder is pure WASM like Draco, see web/asset-capabilities.ts), `selectVariant`
// picks the smaller meshopt encoding and Babylon's glTF loader auto-decodes it via
// MeshoptCompression.Default (CDN decoder for now; no configureGlbDecoders wiring
// needed, unlike Draco's self-hosted path). meshopt is encoded offline here by the
// `meshoptimizer` WASM encoder; its output is committed.
const TUBES = 96; // segments around the torus' main ring
const ARC = 48; // segments around the tube cross-section
const TORUS_R = 0.35; // main ring radius
const TUBE_R = 0.16; // tube radius (R + r ≈ 0.5 → unit footprint like the others)

const iPositions = [];
const iNormals = [];
const iIndices = [];
for (let i = 0; i <= TUBES; i++) {
  const u = (i / TUBES) * 2 * Math.PI;
  const cu = Math.cos(u);
  const su = Math.sin(u);
  for (let j = 0; j <= ARC; j++) {
    const v = (j / ARC) * 2 * Math.PI;
    const cv = Math.cos(v);
    const sv = Math.sin(v);
    iPositions.push((TORUS_R + TUBE_R * cv) * cu, TUBE_R * sv, (TORUS_R + TUBE_R * cv) * su);
    iNormals.push(cv * cu, sv, cv * su); // outward tube normal
  }
}
const iStride = ARC + 1;
for (let i = 0; i < TUBES; i++) {
  for (let j = 0; j < ARC; j++) {
    const a = i * iStride + j;
    const b = a + iStride;
    iIndices.push(a, b, a + 1, a + 1, b, b + 1);
  }
}
const idolVertexCount = iPositions.length / 3; // (TUBES+1)*(ARC+1) = 4753, < 65535
if (idolVertexCount > 65535) throw new Error("idol vertex count exceeds Uint16 index range");

const idoc = new Document();
const ibuf = idoc.createBuffer();
const iPos = idoc.createAccessor().setType("VEC3").setArray(new Float32Array(iPositions)).setBuffer(ibuf);
const iNrm = idoc.createAccessor().setType("VEC3").setArray(new Float32Array(iNormals)).setBuffer(ibuf);
const iIdx = idoc.createAccessor().setType("SCALAR").setArray(new Uint16Array(iIndices)).setBuffer(ibuf);
const imat = idoc
  .createMaterial("idol")
  .setBaseColorFactor([0.36, 0.7, 0.85, 1]) // teal, distinct from the gold relic
  .setMetallicFactor(0.1)
  .setRoughnessFactor(0.6)
  .setDoubleSided(true);
const iprim = idoc
  .createPrimitive()
  .setAttribute("POSITION", iPos)
  .setAttribute("NORMAL", iNrm)
  .setIndices(iIdx)
  .setMaterial(imat);
idoc.createScene().addChild(idoc.createNode("idol").setMesh(idoc.createMesh("idol").addPrimitive(iprim)));

// One IO that knows the meshopt extension + encoder. Writing before the meshopt
// transform yields a plain glb; applying meshopt() then writing yields the
// EXT_meshopt_compression one.
const iio = new NodeIO()
  .registerExtensions([EXTMeshoptCompression])
  .registerDependencies({ "meshopt.encoder": MeshoptEncoder });

// Raw first (before the in-place meshopt transform mutates the document).
const idolRawPath = join(outDir, "idol.glb");
writeFileSync(idolRawPath, await iio.writeBinary(idoc));

await MeshoptEncoder.ready;
await idoc.transform(meshopt({ encoder: MeshoptEncoder }));
const idolMeshoptPath = join(outDir, "idol.meshopt.glb");
writeFileSync(idolMeshoptPath, await iio.writeBinary(idoc));

const idolRawBytes = statSync(idolRawPath).size;
const idolMeshoptBytes = statSync(idolMeshoptPath).size;
console.log(`wrote models/idol.glb         (${idolRawBytes} bytes, ${idolVertexCount} verts, raw)`);
console.log(
  `wrote models/idol.meshopt.glb (${idolMeshoptBytes} bytes, ${(
    (idolMeshoptBytes / idolRawBytes) *
    100
  ).toFixed(1)}% of raw — meshopt)`,
);
if (idolMeshoptBytes >= idolRawBytes) {
  console.warn(
    "WARNING: meshopt variant is not smaller than raw — selectVariant would pick raw and the " +
      "meshopt decoder path wouldn't be exercised. Increase mesh density.",
  );
}

// --- Self-host Babylon's version-matched browser Draco decoder ----------------
// Copy the wrapper JS + wasm binary + JS fallback out of @babylonjs/core's
// bundled assets so the page decodes Draco fully offline, with a wrapper/wasm
// pair guaranteed to match the installed Babylon version (no CDN, no skew).
const dracoSrc = join(here, "..", "node_modules", "@babylonjs", "core", "assets", "Draco");
const dracoDest = join(here, "draco");
mkdirSync(dracoDest, { recursive: true });
for (const f of ["draco_wasm_wrapper_gltf.js", "draco_decoder_gltf.wasm", "draco_decoder_gltf.js"]) {
  copyFileSync(join(dracoSrc, f), join(dracoDest, f));
  console.log(`copied draco/${f}`);
}
