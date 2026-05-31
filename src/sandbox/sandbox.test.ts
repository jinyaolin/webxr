import { describe, it, expect } from "vitest";
import {
  ScriptSandbox,
  runSandbox,
  type SandboxLimits,
} from "./sandbox.js";
import type { Entity, Vec3 } from "../scene-schema/scene-schema.js";

const limits = (maxCalls: number): SandboxLimits => ({ maxCalls });

const worldSet = { op: "worldSet", key: "score", value: 11 } as const;
const loadScene = { op: "loadScene", sceneId: "bonus" } as const;
const spawn = {
  op: "spawn",
  id: "treasure",
  model: "treasure.glb",
  transform: { position: [1, 0, 2] as Vec3 },
} as const;
const playAnim = { op: "playAnim", target: "relic", clip: "spin" } as const;
const playSound = { op: "playSound", sound: "chime" } as const;
const setVisible = { op: "setVisible", target: "rune", visible: true } as const;

function entity(id: string, overrides: Partial<Entity> = {}): Entity {
  return { id, model: `${id}.glb`, transform: { position: [0, 0, 0] }, ...overrides };
}

describe("ScriptSandbox.call — whitelist + quota at the boundary", () => {
  it("accepts a whitelisted call and echoes the validated primitive", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    expect(sandbox.call(worldSet)).toEqual({ ok: true, primitive: worldSet });
  });

  it("rejects a call outside the whitelist without buffering it", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    const outcome = sandbox.call({ op: "evalJs", code: "while(1){}" });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("rejected");
    if (outcome.reason !== "rejected") return;
    expect(outcome.issues.length).toBeGreaterThan(0);
    expect(sandbox.finish().commands).toEqual([]);
    expect(sandbox.finish().intents).toEqual([]);
  });

  it("surfaces dotted-path issues for a malformed call", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    const outcome = sandbox.call({ op: "spawn", id: "x", model: "m.glb", transform: { position: [1, 2] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok || outcome.reason !== "rejected") return;
    expect(outcome.issues[0]?.path).toContain("transform.position");
  });
});

describe("ScriptSandbox — the API call quota (anti-spam, the pure resource limit)", () => {
  it("allows exactly maxCalls calls, then drops the rest", () => {
    const sandbox = new ScriptSandbox({ limits: limits(2) });
    expect(sandbox.call(playSound).ok).toBe(true);
    expect(sandbox.call(playSound).ok).toBe(true);
    const third = sandbox.call(playSound);
    expect(third).toEqual({ ok: false, reason: "quota_exceeded", limit: 2 });
  });

  it("charges malformed calls against the budget too (cannot dodge the quota by spamming junk)", () => {
    const sandbox = new ScriptSandbox({ limits: limits(2) });
    expect(sandbox.call({ op: "nope" }).ok).toBe(false); // rejected, but counted
    expect(sandbox.call({ op: "nope" }).ok).toBe(false); // rejected, but counted
    const third = sandbox.call(playAnim);
    expect(third).toEqual({ ok: false, reason: "quota_exceeded", limit: 2 });
  });

  it("does not buffer or count a call once the budget is spent", () => {
    const sandbox = new ScriptSandbox({ limits: limits(1) });
    sandbox.call(playAnim);
    sandbox.call(worldSet); // dropped by quota
    sandbox.call(loadScene); // dropped by quota
    const result = sandbox.finish();
    expect(result.callCount).toBe(1);
    expect(result.commands.map((c) => c.op)).toEqual(["playAnim"]);
    expect(result.intents).toEqual([]);
    expect(result.quotaExceeded).toBe(true);
  });

  it("reports quotaExceeded false when the script stays within budget", () => {
    const sandbox = new ScriptSandbox({ limits: limits(4) });
    sandbox.call(playAnim);
    sandbox.call(worldSet);
    expect(sandbox.finish().quotaExceeded).toBe(false);
  });
});

describe("ScriptSandbox.finish — the §3.2.1 split of an eval", () => {
  it("routes presentational calls to local commands and authoritative calls to server intents", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    for (const call of [playAnim, worldSet, setVisible, loadScene, spawn]) sandbox.call(call);
    const result = sandbox.finish();
    expect(result.commands.map((c) => c.op)).toEqual(["playAnim", "setVisible"]);
    expect(result.intents.map((i) => i.op)).toEqual(["worldSet", "loadScene", "spawn"]);
    expect(result.rejected).toEqual([]);
    expect(result.callCount).toBe(5);
  });

  it("applies the same presentational defaults as the interpreter", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    sandbox.call(playAnim);
    sandbox.call(playSound);
    expect(sandbox.finish().commands).toEqual([
      { kind: "command", op: "playAnim", target: "relic", clip: "spin", loop: false },
      { kind: "command", op: "playSound", sound: "chime", volume: 1 },
    ]);
  });

  it("collects rejected calls with their per-eval index, keeping valid ones", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    sandbox.call(playAnim); // index 0, ok
    sandbox.call({ op: "evalJs" }); // index 1, rejected
    sandbox.call(loadScene); // index 2, ok
    const result = sandbox.finish();
    expect(result.commands.map((c) => c.op)).toEqual(["playAnim"]);
    expect(result.intents.map((i) => i.op)).toEqual(["loadScene"]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.index).toBe(1);
  });

  it("returns empty buckets for an evaluation that called nothing", () => {
    expect(new ScriptSandbox({ limits: limits(8) }).finish()).toEqual({
      commands: [],
      intents: [],
      rejected: [],
      callCount: 0,
      quotaExceeded: false,
    });
  });
});

describe("ScriptSandbox read surface — world.get / getEntity over the snapshot", () => {
  it("serves injected world values and entities, undefined for misses", () => {
    const sandbox = new ScriptSandbox({
      limits: limits(8),
      world: { score: 7, holder: "hero-1", unlocked: true },
      entities: { door: entity("door", { visible: false }) },
    });
    expect(sandbox.worldGet("score")).toBe(7);
    expect(sandbox.worldGet("holder")).toBe("hero-1");
    expect(sandbox.worldGet("missing")).toBeUndefined();
    expect(sandbox.getEntity("door")?.visible).toBe(false);
    expect(sandbox.getEntity("ghost")).toBeUndefined();
  });

  it("defaults to an empty snapshot when none is injected", () => {
    const sandbox = new ScriptSandbox({ limits: limits(8) });
    expect(sandbox.worldGet("score")).toBeUndefined();
    expect(sandbox.getEntity("door")).toBeUndefined();
  });

  it("does not charge reads against the call quota", () => {
    const sandbox = new ScriptSandbox({ limits: limits(1), world: { score: 1 } });
    sandbox.worldGet("score");
    sandbox.worldGet("score");
    expect(sandbox.call(worldSet).ok).toBe(true); // the one budgeted call still fits
  });

  it("returns a deep clone from getEntity, so a script can't mutate the snapshot", () => {
    const door = entity("door", { visible: false, transform: { position: [1, 2, 3] } });
    const sandbox = new ScriptSandbox({ limits: limits(8), entities: { door } });

    const got = sandbox.getEntity("door");
    expect(got).toEqual(door);
    expect(got).not.toBe(door); // a fresh object, not the live snapshot reference

    // Mutating what the script got back must not reach into the host's snapshot.
    got!.visible = true;
    got!.transform.position[0] = 999;
    expect(sandbox.getEntity("door")?.visible).toBe(false);
    expect(sandbox.getEntity("door")?.transform.position).toEqual([1, 2, 3]);
  });

  it("returns an independent clone on each getEntity call (nested objects too)", () => {
    const door = entity("door");
    const sandbox = new ScriptSandbox({ limits: limits(8), entities: { door } });
    expect(sandbox.getEntity("door")?.transform).not.toBe(sandbox.getEntity("door")?.transform);
  });

  it("never leaks Object.prototype members through the read face (script controls the key)", () => {
    const sandbox = new ScriptSandbox({
      limits: limits(8),
      world: { score: 1 },
      entities: { door: entity("door") },
    });
    // A bare `this.world[key]` would walk the prototype chain and hand back a live
    // host function for inherited names; an absent key must always read `undefined`.
    expect(sandbox.worldGet("toString")).toBeUndefined();
    expect(sandbox.worldGet("constructor")).toBeUndefined();
    expect(sandbox.worldGet("__proto__")).toBeUndefined();
    // `getEntity` is worse unguarded: an inherited function reaches `structuredClone`,
    // which throws DataCloneError. The guard turns these into a clean `undefined`.
    expect(() => sandbox.getEntity("valueOf")).not.toThrow();
    expect(sandbox.getEntity("valueOf")).toBeUndefined();
    expect(sandbox.getEntity("hasOwnProperty")).toBeUndefined();
    expect(sandbox.getEntity("__proto__")).toBeUndefined();
  });
});

describe("ScriptSandbox.reset — reuse across evaluations", () => {
  it("clears the call stream and budget but keeps the snapshot", () => {
    const sandbox = new ScriptSandbox({ limits: limits(1), world: { score: 9 } });
    sandbox.call(playAnim);
    expect(sandbox.call(playSound).ok).toBe(false); // quota spent
    sandbox.reset();
    expect(sandbox.finish()).toMatchObject({ callCount: 0, quotaExceeded: false, commands: [] });
    expect(sandbox.call(playSound).ok).toBe(true); // budget refreshed
    expect(sandbox.worldGet("score")).toBe(9); // snapshot survived reset
  });
});

describe("runSandbox — batch convenience under one quota", () => {
  it("routes a mixed batch like routePrimitives but enforces the budget", () => {
    const result = runSandbox([playAnim, worldSet, setVisible, loadScene], limits(8));
    expect(result.commands.map((c) => c.op)).toEqual(["playAnim", "setVisible"]);
    expect(result.intents.map((i) => i.op)).toEqual(["worldSet", "loadScene"]);
    expect(result.quotaExceeded).toBe(false);
  });

  it("drops calls past the budget in a batch", () => {
    const result = runSandbox([worldSet, worldSet, worldSet], limits(2));
    expect(result.intents).toHaveLength(2);
    expect(result.callCount).toBe(2);
    expect(result.quotaExceeded).toBe(true);
  });
});
