import { describe, it, expect } from "vitest";
import {
  interpretEvent,
  applyEffects,
  type Effect,
  type SceneRuntime,
} from "./interpret.js";
import type { Scene } from "../scene-schema/scene-schema.js";

function sceneWith(triggers: Scene["entities"][number]["triggers"]): Scene {
  return {
    version: 1,
    sceneId: "scene-001",
    entities: [
      {
        id: "cube",
        model: "cube.glb",
        transform: { position: [0, 0, 0] },
        ...(triggers !== undefined ? { triggers } : {}),
      },
    ],
  };
}

describe("interpretEvent", () => {
  it("returns no effects when the target entity does not exist", () => {
    const scene = sceneWith([
      { on: "select", actions: [{ type: "loadScene", sceneId: "next" }] },
    ]);
    expect(interpretEvent(scene, { type: "select", entityId: "ghost" })).toEqual([]);
  });

  it("returns no effects for an entity that has no triggers", () => {
    const scene = sceneWith(undefined);
    expect(interpretEvent(scene, { type: "gaze", entityId: "cube" })).toEqual([]);
  });

  it("ignores triggers whose event type does not match", () => {
    const scene = sceneWith([
      { on: "select", actions: [{ type: "playSound", sound: "ping" }] },
    ]);
    expect(interpretEvent(scene, { type: "gaze", entityId: "cube" })).toEqual([]);
  });

  it("fires immediately when a matching trigger has no dwell duration", () => {
    const scene = sceneWith([
      { on: "select", actions: [{ type: "setVisible", target: "cube", visible: false }] },
    ]);
    const effects = interpretEvent(scene, { type: "select", entityId: "cube" });
    expect(effects).toEqual<Effect[]>([
      { kind: "command", op: "setVisible", target: "cube", visible: false },
    ]);
  });

  it("does not fire a dwell trigger before the threshold is met", () => {
    const scene = sceneWith([
      { on: "gaze", duration: 2, actions: [{ type: "playSound", sound: "ping" }] },
    ]);
    expect(
      interpretEvent(scene, { type: "gaze", entityId: "cube", heldSeconds: 1.5 }),
    ).toEqual([]);
  });

  it("does not fire a dwell trigger when no held time is supplied", () => {
    const scene = sceneWith([
      { on: "gaze", duration: 2, actions: [{ type: "playSound", sound: "ping" }] },
    ]);
    expect(interpretEvent(scene, { type: "gaze", entityId: "cube" })).toEqual([]);
  });

  it("fires a dwell trigger once the threshold is reached", () => {
    const scene = sceneWith([
      { on: "gaze", duration: 2, actions: [{ type: "playSound", sound: "ping" }] },
    ]);
    const effects = interpretEvent(scene, {
      type: "gaze",
      entityId: "cube",
      heldSeconds: 2,
    });
    expect(effects).toEqual<Effect[]>([
      { kind: "command", op: "playSound", sound: "ping", volume: 1 },
    ]);
  });

  it("resolves action defaults (loop=false, volume=1) and preserves explicit values", () => {
    const scene = sceneWith([
      {
        on: "select",
        actions: [
          { type: "playAnim", target: "cube", clip: "spin" },
          { type: "playAnim", target: "cube", clip: "wave", loop: true },
          { type: "playSound", sound: "loud", volume: 0.25 },
        ],
      },
    ]);
    const effects = interpretEvent(scene, { type: "select", entityId: "cube" });
    expect(effects).toEqual<Effect[]>([
      { kind: "command", op: "playAnim", target: "cube", clip: "spin", loop: false },
      { kind: "command", op: "playAnim", target: "cube", clip: "wave", loop: true },
      { kind: "command", op: "playSound", sound: "loud", volume: 0.25 },
    ]);
  });

  it("routes loadScene as an authoritative intent, not a local command", () => {
    const scene = sceneWith([
      { on: "select", actions: [{ type: "loadScene", sceneId: "level-2" }] },
    ]);
    const effects = interpretEvent(scene, { type: "select", entityId: "cube" });
    expect(effects).toEqual<Effect[]>([
      { kind: "intent", op: "loadScene", sceneId: "level-2" },
    ]);
  });

  it("emits effects from multiple matching triggers in declaration order", () => {
    const scene = sceneWith([
      { on: "select", actions: [{ type: "setVisible", target: "cube", visible: true }] },
      { on: "gaze", actions: [{ type: "playSound", sound: "ignored" }] },
      { on: "select", actions: [{ type: "loadScene", sceneId: "next" }] },
    ]);
    const effects = interpretEvent(scene, { type: "select", entityId: "cube" });
    expect(effects).toEqual<Effect[]>([
      { kind: "command", op: "setVisible", target: "cube", visible: true },
      { kind: "intent", op: "loadScene", sceneId: "next" },
    ]);
  });
});

class RecordingRuntime implements SceneRuntime {
  readonly calls: string[] = [];
  playAnim(target: string, clip: string, loop: boolean): void {
    this.calls.push(`playAnim:${target}:${clip}:${loop}`);
  }
  playSound(sound: string, volume: number): void {
    this.calls.push(`playSound:${sound}:${volume}`);
  }
  setVisible(target: string, visible: boolean): void {
    this.calls.push(`setVisible:${target}:${visible}`);
  }
  sendSceneChangeIntent(sceneId: string): void {
    this.calls.push(`intent:${sceneId}`);
  }
}

describe("applyEffects", () => {
  it("dispatches every effect to the runtime, preserving order", () => {
    const runtime = new RecordingRuntime();
    const effects: Effect[] = [
      { kind: "command", op: "playAnim", target: "cube", clip: "spin", loop: true },
      { kind: "command", op: "playSound", sound: "ping", volume: 0.5 },
      { kind: "command", op: "setVisible", target: "cube", visible: false },
      { kind: "intent", op: "loadScene", sceneId: "level-2" },
    ];
    applyEffects(effects, runtime);
    expect(runtime.calls).toEqual([
      "playAnim:cube:spin:true",
      "playSound:ping:0.5",
      "setVisible:cube:false",
      "intent:level-2",
    ]);
  });

  it("sends scene changes through the intent seam, not as a local command", () => {
    const runtime = new RecordingRuntime();
    applyEffects([{ kind: "intent", op: "loadScene", sceneId: "boss" }], runtime);
    expect(runtime.calls).toEqual(["intent:boss"]);
  });

  it("does nothing for an empty effect list", () => {
    const runtime = new RecordingRuntime();
    applyEffects([], runtime);
    expect(runtime.calls).toEqual([]);
  });
});
