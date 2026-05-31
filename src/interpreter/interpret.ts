import type {
  Scene,
  Action,
  TriggerEvent,
} from "../scene-schema/scene-schema.js";

/**
 * Layer 1 scene-script interpreter — the headless control logic that turns a
 * validated scene + an incoming runtime event into the effects the XR runtime
 * should carry out. Kept as a pure function so it can be unit-tested without a
 * headset; the real Babylon/WebXR runtime plugs in via the SceneRuntime seam.
 *
 * Authoritative-state routing (spec §3.2.1): effects that change authoritative
 * state — currently only `loadScene` (scene progression) — are emitted as an
 * `intent` to be sent to the server, never run locally. Purely presentational
 * effects (`playAnim` / `playSound` / `setVisible`) are emitted as local
 * `command`s.
 */

/** An event raised by the runtime when a player interacts with an entity. */
export interface RuntimeEvent {
  type: TriggerEvent;
  entityId: string;
  /** Seconds the interaction has been held — required for dwell triggers. */
  heldSeconds?: number;
}

/** A local, presentational runtime command (safe to run client-side). */
export type Command =
  | { kind: "command"; op: "playAnim"; target: string; clip: string; loop: boolean }
  | { kind: "command"; op: "playSound"; sound: string; volume: number }
  | { kind: "command"; op: "setVisible"; target: string; visible: boolean };

/** An authoritative-state change request that must be arbitrated by the server. */
export interface Intent {
  kind: "intent";
  op: "loadScene";
  sceneId: string;
}

export type Effect = Command | Intent;

/**
 * Presentational defaults shared with the Layer 2 vocabulary. Exported so
 * `script-primitives` imports them rather than re-declaring its own copies — a
 * Layer 2 `playAnim`/`playSound` and a Layer 1 one stay byte-identical because
 * the default that fills an omitted `loop`/`volume` is literally the same value.
 */
export const DEFAULT_LOOP = false;
export const DEFAULT_VOLUME = 1;

function toEffect(action: Action): Effect {
  switch (action.type) {
    case "playAnim":
      return {
        kind: "command",
        op: "playAnim",
        target: action.target,
        clip: action.clip,
        loop: action.loop ?? DEFAULT_LOOP,
      };
    case "playSound":
      return {
        kind: "command",
        op: "playSound",
        sound: action.sound,
        volume: action.volume ?? DEFAULT_VOLUME,
      };
    case "setVisible":
      return {
        kind: "command",
        op: "setVisible",
        target: action.target,
        visible: action.visible,
      };
    case "loadScene":
      return { kind: "intent", op: "loadScene", sceneId: action.sceneId };
  }
}

function dwellSatisfied(duration: number | undefined, heldSeconds: number | undefined): boolean {
  if (duration === undefined) return true;
  return heldSeconds !== undefined && heldSeconds >= duration;
}

/**
 * Resolve the ordered list of effects a single runtime event produces against a
 * (already validated) scene. Returns an empty array when the target entity does
 * not exist or no trigger matches — never throws.
 */
export function interpretEvent(scene: Scene, event: RuntimeEvent): Effect[] {
  const entity = scene.entities.find((e) => e.id === event.entityId);
  if (entity === undefined) return [];

  const effects: Effect[] = [];
  for (const trigger of entity.triggers ?? []) {
    if (trigger.on !== event.type) continue;
    if (!dwellSatisfied(trigger.duration, event.heldSeconds)) continue;
    for (const action of trigger.actions) {
      effects.push(toEffect(action));
    }
  }
  return effects;
}

/**
 * The boundary the real XR runtime implements. Presentational ops run locally;
 * `sendSceneChangeIntent` hands an authoritative change to the server layer.
 */
export interface SceneRuntime {
  playAnim(target: string, clip: string, loop: boolean): void;
  playSound(sound: string, volume: number): void;
  setVisible(target: string, visible: boolean): void;
  sendSceneChangeIntent(sceneId: string): void;
}

/** Dispatch interpreted effects to a concrete runtime, preserving order. */
export function applyEffects(effects: readonly Effect[], runtime: SceneRuntime): void {
  for (const effect of effects) {
    if (effect.kind === "intent") {
      runtime.sendSceneChangeIntent(effect.sceneId);
      continue;
    }
    switch (effect.op) {
      case "playAnim":
        runtime.playAnim(effect.target, effect.clip, effect.loop);
        break;
      case "playSound":
        runtime.playSound(effect.sound, effect.volume);
        break;
      case "setVisible":
        runtime.setVisible(effect.target, effect.visible);
        break;
    }
  }
}
