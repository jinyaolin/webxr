import { describe, it, expect } from "vitest";
import {
  ScriptPrimitiveSchema,
  parsePrimitive,
  primitiveKind,
  classifyPrimitive,
  routePrimitives,
  type ScriptPrimitive,
} from "./script-primitives.js";

const worldSet: ScriptPrimitive = { op: "worldSet", key: "score", value: 11 };
const loadScene: ScriptPrimitive = { op: "loadScene", sceneId: "bonus" };
const spawn: ScriptPrimitive = {
  op: "spawn",
  id: "treasure",
  model: "treasure.glb",
  transform: { position: [1, 0, 2] },
};
const despawn: ScriptPrimitive = { op: "despawn", id: "treasure" };
const playAnim: ScriptPrimitive = { op: "playAnim", target: "relic", clip: "spin" };
const playSound: ScriptPrimitive = { op: "playSound", sound: "chime" };
const setVisible: ScriptPrimitive = { op: "setVisible", target: "rune", visible: true };

describe("ScriptPrimitiveSchema — whitelist (the capability ceiling)", () => {
  it("accepts every primitive in the minimal orthogonal core", () => {
    for (const p of [worldSet, loadScene, spawn, despawn, playAnim, playSound, setVisible]) {
      expect(ScriptPrimitiveSchema.safeParse(p).success).toBe(true);
    }
  });

  it("accepts the three scalar shapes of a world value", () => {
    for (const value of ["hero-1", 42, true]) {
      expect(ScriptPrimitiveSchema.safeParse({ op: "worldSet", key: "k", value }).success).toBe(true);
    }
  });

  it("rejects a non-scalar world value (arrays/objects are outside the core)", () => {
    expect(ScriptPrimitiveSchema.safeParse({ op: "worldSet", key: "k", value: [1, 2] }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "worldSet", key: "k", value: { a: 1 } }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "worldSet", key: "k", value: null }).success).toBe(false);
  });

  it("rejects an unknown op (anything outside the whitelist)", () => {
    expect(ScriptPrimitiveSchema.safeParse({ op: "evalJs", code: "while(1){}" }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "httpGet", url: "http://x" }).success).toBe(false);
  });

  it("rejects malformed primitives (missing/empty required fields)", () => {
    expect(ScriptPrimitiveSchema.safeParse({ op: "loadScene" }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "loadScene", sceneId: "" }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "spawn", id: "x", model: "m.glb" }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "setVisible", target: "x" }).success).toBe(false);
  });

  it("clamps volume to [0,1]", () => {
    expect(ScriptPrimitiveSchema.safeParse({ op: "playSound", sound: "s", volume: 1.5 }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "playSound", sound: "s", volume: -0.1 }).success).toBe(false);
    expect(ScriptPrimitiveSchema.safeParse({ op: "playSound", sound: "s", volume: 0.5 }).success).toBe(true);
  });
});

describe("parsePrimitive — typed Result gate", () => {
  it("returns the parsed primitive on success", () => {
    const r = parsePrimitive(loadScene);
    expect(r).toEqual({ ok: true, primitive: loadScene });
  });

  it("returns dotted-path issues on failure, never throws", () => {
    const r = parsePrimitive({ op: "spawn", id: "x", model: "m.glb", transform: { position: [1, 2] } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues[0]?.path).toContain("transform.position");
  });

  it("reports an unknown op as a rejected primitive", () => {
    const r = parsePrimitive({ op: "nope" });
    expect(r.ok).toBe(false);
  });
});

describe("primitiveKind — §3.2.1 classification", () => {
  it("routes state-changing primitives as authoritative", () => {
    for (const p of [worldSet, loadScene, spawn, despawn]) {
      expect(primitiveKind(p)).toBe("authoritative");
    }
  });

  it("routes visual/audio primitives as presentational", () => {
    for (const p of [playAnim, playSound, setVisible]) {
      expect(primitiveKind(p)).toBe("presentational");
    }
  });
});

describe("classifyPrimitive — primitive → effect", () => {
  it("maps authoritative primitives to server-bound intents", () => {
    expect(classifyPrimitive(worldSet)).toEqual({ kind: "intent", op: "worldSet", key: "score", value: 11 });
    expect(classifyPrimitive(loadScene)).toEqual({ kind: "intent", op: "loadScene", sceneId: "bonus" });
    expect(classifyPrimitive(spawn)).toEqual({
      kind: "intent",
      op: "spawn",
      id: "treasure",
      model: "treasure.glb",
      transform: { position: [1, 0, 2] },
    });
    expect(classifyPrimitive(despawn)).toEqual({ kind: "intent", op: "despawn", id: "treasure" });
  });

  it("maps presentational primitives to local commands", () => {
    expect(classifyPrimitive(playAnim)).toEqual({
      kind: "command",
      op: "playAnim",
      target: "relic",
      clip: "spin",
      loop: false,
    });
    expect(classifyPrimitive(setVisible)).toEqual({
      kind: "command",
      op: "setVisible",
      target: "rune",
      visible: true,
    });
  });

  it("applies the same presentational defaults as the Layer 1 interpreter", () => {
    expect(classifyPrimitive(playAnim)).toMatchObject({ loop: false });
    expect(classifyPrimitive(playSound)).toMatchObject({ volume: 1 });
  });

  it("honors supplied optional values over defaults", () => {
    expect(classifyPrimitive({ op: "playAnim", target: "r", clip: "c", loop: true })).toMatchObject({ loop: true });
    expect(classifyPrimitive({ op: "playSound", sound: "s", volume: 0.25 })).toMatchObject({ volume: 0.25 });
  });
});

describe("routePrimitives — the §3.2.1 split of a sandbox-eval batch", () => {
  it("splits a mixed batch into local commands vs server intents", () => {
    const routing = routePrimitives([playAnim, worldSet, setVisible, loadScene]);
    expect(routing.commands.map((c) => c.op)).toEqual(["playAnim", "setVisible"]);
    expect(routing.intents.map((i) => i.op)).toEqual(["worldSet", "loadScene"]);
    expect(routing.rejected).toEqual([]);
  });

  it("preserves input order within each bucket", () => {
    const routing = routePrimitives([
      { op: "worldSet", key: "a", value: 1 },
      { op: "worldSet", key: "b", value: 2 },
      playSound,
    ]);
    expect(routing.intents).toMatchObject([
      { op: "worldSet", key: "a" },
      { op: "worldSet", key: "b" },
    ]);
    expect(routing.commands.map((c) => c.op)).toEqual(["playSound"]);
  });

  it("collects rejected calls with their batch index, without dropping valid ones", () => {
    const routing = routePrimitives([playAnim, { op: "evalJs" }, loadScene]);
    expect(routing.commands.map((c) => c.op)).toEqual(["playAnim"]);
    expect(routing.intents.map((i) => i.op)).toEqual(["loadScene"]);
    expect(routing.rejected).toHaveLength(1);
    expect(routing.rejected[0]?.index).toBe(1);
    expect(routing.rejected[0]?.issues.length).toBeGreaterThan(0);
  });

  it("returns empty buckets for an empty batch", () => {
    expect(routePrimitives([])).toEqual({ commands: [], intents: [], rejected: [] });
  });
});
