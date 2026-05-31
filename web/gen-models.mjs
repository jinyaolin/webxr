// Dev-only generator for the Phase 0 placeholder glb assets the page loads.
//
// It hand-rolls valid glTF-binary (.glb) files — a 24-vertex unit cube (±0.5)
// with outward normals and a coloured PBR material — with zero dependencies, so
// the page has *real* glb bytes to fetch + parse + instantiate (the genuinely
// headless-untestable mile of the asset pipeline) without pulling in a heavy
// exporter or committing opaque binaries from elsewhere. Each model gets a
// distinct baseColour so a glb mesh is visibly different from the grey box the
// runtime falls back to before the bytes arrive.
//
// The cube is size 1 at the origin on purpose: the scene's per-entity transform
// (scale/rotation) shapes it into floor slabs, pillars, doors, etc. exactly the
// way it shaped the placeholder boxes — only the colour (and the fact it came
// from a real glb) changes.
//
// Run:  npm run gen:models   (output → web/models/*.glb, committed static assets)

import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

// Six cube faces, each as 4 vertices (CCW) + a shared outward normal.
const faces = [
  { n: [1, 0, 0], v: [[0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5], [0.5, -0.5, 0.5]] },
  { n: [-1, 0, 0], v: [[-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5], [-0.5, -0.5, -0.5]] },
  { n: [0, 1, 0], v: [[-0.5, 0.5, -0.5], [-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5]] },
  { n: [0, -1, 0], v: [[-0.5, -0.5, 0.5], [-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5]] },
  { n: [0, 0, 1], v: [[0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, -0.5, 0.5]] },
  { n: [0, 0, -1], v: [[-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5], [0.5, -0.5, -0.5]] },
];

const positions = [];
const normals = [];
const indices = [];
for (const f of faces) {
  const base = positions.length / 3;
  for (const p of f.v) {
    positions.push(...p);
    normals.push(...f.n);
  }
  indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

const idx = new Uint16Array(indices); // 36 × u16 = 72 bytes
const pos = new Float32Array(positions); // 24 × vec3 = 288 bytes
const nor = new Float32Array(normals); // 24 × vec3 = 288 bytes

const idxLen = idx.byteLength;
const posOffset = idxLen;
const norOffset = posOffset + pos.byteLength;
const binLength = norOffset + nor.byteLength; // 648, already 4-aligned

const bin = new Uint8Array(binLength);
bin.set(new Uint8Array(idx.buffer), 0);
bin.set(new Uint8Array(pos.buffer), posOffset);
bin.set(new Uint8Array(nor.buffer), norOffset);

const MAGIC = 0x46546c67; // "glTF"
const JSON_TYPE = 0x4e4f534a; // "JSON"
const BIN_TYPE = 0x004e4942; // "BIN\0"

function pad4(bytes, fill) {
  const rem = bytes.length % 4;
  if (rem === 0) return bytes;
  const out = new Uint8Array(bytes.length + (4 - rem));
  out.set(bytes);
  out.fill(fill, bytes.length);
  return out;
}

function buildGlb(color) {
  const gltf = {
    asset: { version: "2.0", generator: "antigravity-min-glb" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 1, NORMAL: 2 }, indices: 0, material: 0 }] }],
    materials: [
      {
        pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: 0.05, roughnessFactor: 0.75 },
        doubleSided: true,
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5123, count: indices.length, type: "SCALAR" },
      { bufferView: 1, componentType: 5126, count: positions.length / 3, type: "VEC3", min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      { bufferView: 2, componentType: 5126, count: normals.length / 3, type: "VEC3" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: idxLen, target: 34963 },
      { buffer: 0, byteOffset: posOffset, byteLength: pos.byteLength, target: 34962 },
      { buffer: 0, byteOffset: norOffset, byteLength: nor.byteLength, target: 34962 },
    ],
    buffers: [{ byteLength: binLength }],
  };

  const jsonChunk = pad4(new TextEncoder().encode(JSON.stringify(gltf)), 0x20);
  const binChunk = pad4(bin, 0x00);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let o = 0;
  dv.setUint32(o, MAGIC, true); o += 4;
  dv.setUint32(o, 2, true); o += 4;
  dv.setUint32(o, total, true); o += 4;
  dv.setUint32(o, jsonChunk.length, true); o += 4;
  dv.setUint32(o, JSON_TYPE, true); o += 4;
  out.set(jsonChunk, o); o += jsonChunk.length;
  dv.setUint32(o, binChunk.length, true); o += 4;
  dv.setUint32(o, BIN_TYPE, true); o += 4;
  out.set(binChunk, o);
  return out;
}

const palette = {
  "floor.glb": [0.4, 0.45, 0.52],
  "pillar.glb": [0.62, 0.56, 0.44],
  "door.glb": [0.5, 0.32, 0.2],
  "pedestal.glb": [0.36, 0.4, 0.44],
  "relic.glb": [0.88, 0.72, 0.22],
  "rune.glb": [0.25, 0.72, 0.82],
};

const outDir = join(here, "models");
mkdirSync(outDir, { recursive: true });
for (const [name, color] of Object.entries(palette)) {
  const glb = buildGlb(color);
  writeFileSync(join(outDir, name), glb);
  console.log(`wrote models/${name} (${glb.length} bytes)`);
}
