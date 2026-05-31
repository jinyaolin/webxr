import { describe, it, expect, afterEach } from "vitest";
import { validateSceneScript } from "../validation/validate-scene.js";
import { interpretEvent, applyEffects } from "../interpreter/interpret.js";
import type { Scene, Vec3 } from "../scene-schema/scene-schema.js";
import type { XrSceneHost } from "./fake-scene-runtime.js";

/**
 * Observable behaviour every XrSceneHost must exhibit, regardless of engine.
 *
 * This is the contract the test pyramid's T2 tier (§5.2) pins down: a runtime is
 * "correct" iff it builds the declared entities, carries out presentational
 * commands locally, and routes scene-change intents to the server channel —
 * observably. The in-memory `FakeSceneRuntime` and the Babylon `NullEngine`
 * adapter are exercised against this SAME suite, so swapping engines is "implement
 * XrSceneHost and stay green" rather than "rewrite the tests".
 */

/** Minimal observable per-entity state any host must expose for the contract. */
export interface RuntimeEntityState {
  id: string;
  position: Vec3;
  /** Euler rotation (radians); defaults to [0,0,0] when the transform omits it. */
  rotation: Vec3;
  /** Per-axis scale; defaults to [1,1,1] when the transform omits it. */
  scale: Vec3;
  visible: boolean;
  animations: { clip: string; loop: boolean }[];
}

/** An XrSceneHost plus the read-side hooks the contract inspects. */
export interface ObservableSceneHost extends XrSceneHost {
  getEntity(id: string): RuntimeEntityState | undefined;
  readonly soundsPlayed: readonly { sound: string; volume: number }[];
  readonly sceneChangeRequests: readonly string[];
  /** Release engine resources (NullEngine etc.); a no-op for in-memory hosts. */
  dispose?(): void;
}

// A door that hides itself after a 1.5s gaze, and on select advances the scene.
const doorScene: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [
    {
      id: "door",
      model: "door.glb",
      transform: { position: [0, 1, -2] },
      triggers: [
        {
          on: "gaze",
          duration: 1.5,
          actions: [
            { type: "playSound", sound: "creak" },
            { type: "setVisible", target: "door", visible: false },
          ],
        },
        { on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] },
      ],
    },
  ],
};

export function runSceneHostContract(
  label: string,
  makeHost: () => ObservableSceneHost,
): void {
  describe(label, () => {
    let host: ObservableSceneHost;
    afterEach(() => host.dispose?.());

    function boot(scene: Scene): ObservableSceneHost {
      const result = validateSceneScript(scene);
      expect(result.ok).toBe(true);
      host = makeHost();
      host.loadScene(scene);
      return host;
    }

    it("builds entities with default visibility and no animations", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "s",
        entities: [{ id: "door", model: "door.glb", transform: { position: [1, 2, 3] } }],
      });
      const door = host.getEntity("door")!;
      expect(door.position).toEqual([1, 2, 3]);
      // An omitted rotation/scale resolves to identity, not "unset".
      expect(door.rotation).toEqual([0, 0, 0]);
      expect(door.scale).toEqual([1, 1, 1]);
      expect(door.visible).toBe(true);
      expect(door.animations).toEqual([]);
    });

    it("honors an entity's declared initial visibility", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "s",
        entities: [
          // A hidden rune that a later setVisible reveal can flip on.
          { id: "rune", model: "m.glb", transform: { position: [0, 0, 0] }, visible: false },
          // An omitted `visible` resolves to shown, same as before.
          { id: "wall", model: "m.glb", transform: { position: [0, 0, 0] } },
        ],
      });
      expect(host.getEntity("rune")!.visible).toBe(false);
      expect(host.getEntity("wall")!.visible).toBe(true);
    });

    it("applies the declared rotation and scale, not just position", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "s",
        entities: [
          {
            id: "pillar",
            model: "m.glb",
            // A tall, thin, quarter-turned box — the kind of varied transform
            // that turns identical unit cubes into a recognisable scene.
            transform: { position: [2, 0, -3], rotation: [0, 1.5, 0], scale: [0.5, 3, 0.5] },
          },
        ],
      });
      const pillar = host.getEntity("pillar")!;
      expect(pillar.position).toEqual([2, 0, -3]);
      expect(pillar.rotation).toEqual([0, 1.5, 0]);
      expect(pillar.scale).toEqual([0.5, 3, 0.5]);
    });

    it("replaces the world on a subsequent loadScene", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "a",
        entities: [{ id: "old", model: "m.glb", transform: { position: [0, 0, 0] } }],
      });
      host.loadScene({
        version: 1,
        sceneId: "b",
        entities: [{ id: "new", model: "m.glb", transform: { position: [0, 0, 0] } }],
      });
      expect(host.getEntity("old")).toBeUndefined();
      expect(host.getEntity("new")).toBeDefined();
    });

    it("records animations, sounds, visibility and scene-change intents", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "s",
        entities: [{ id: "cube", model: "m.glb", transform: { position: [0, 0, 0] } }],
      });
      host.playAnim("cube", "spin", true);
      host.playSound("ping", 0.5);
      host.setVisible("cube", false);
      host.sendSceneChangeIntent("next");

      expect(host.getEntity("cube")!.animations).toEqual([{ clip: "spin", loop: true }]);
      expect(host.getEntity("cube")!.visible).toBe(false);
      expect(host.soundsPlayed).toEqual([{ sound: "ping", volume: 0.5 }]);
      expect(host.sceneChangeRequests).toEqual(["next"]);
    });

    it("ignores commands targeting an entity that was never built", () => {
      host = makeHost();
      host.playAnim("ghost", "spin", false);
      host.setVisible("ghost", true);
      expect(host.getEntity("ghost")).toBeUndefined();
    });

    it("drives validated scene -> interpret -> apply down to engine state", () => {
      boot(doorScene);

      // A brief glance does not meet the dwell threshold: nothing happens.
      applyEffects(
        interpretEvent(doorScene, { type: "gaze", entityId: "door", heldSeconds: 0.5 }),
        host,
      );
      expect(host.getEntity("door")!.visible).toBe(true);
      expect(host.soundsPlayed).toEqual([]);

      // Holding the gaze past 1.5s fires both presentational actions locally.
      applyEffects(
        interpretEvent(doorScene, { type: "gaze", entityId: "door", heldSeconds: 1.6 }),
        host,
      );
      expect(host.getEntity("door")!.visible).toBe(false);
      expect(host.soundsPlayed).toEqual([{ sound: "creak", volume: 1 }]);
    });

    it("routes a scene switch through the server intent channel, not local state", () => {
      boot(doorScene);

      applyEffects(
        interpretEvent(doorScene, { type: "select", entityId: "door" }),
        host,
      );

      // The local world is untouched; only an authoritative intent was emitted.
      expect(host.sceneChangeRequests).toEqual(["room-2"]);
      expect(host.getEntity("door")).toBeDefined();
    });

    it("spawns a runtime entity into the current scene without disturbing it", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "s",
        entities: [{ id: "floor", model: "m.glb", transform: { position: [0, 0, 0] } }],
      });
      // A server-arbitrated spawn joins the declared scene with default visibility.
      host.spawn({ id: "treasure", model: "t.glb", transform: { position: [1, 2, 3] } });
      expect(host.getEntity("floor")).toBeDefined();
      const treasure = host.getEntity("treasure")!;
      expect(treasure.position).toEqual([1, 2, 3]);
      expect(treasure.rotation).toEqual([0, 0, 0]);
      expect(treasure.scale).toEqual([1, 1, 1]);
      expect(treasure.visible).toBe(true);
      expect(treasure.animations).toEqual([]);
    });

    it("spawns honoring a full transform and declared initial visibility", () => {
      host = makeHost();
      host.loadScene({ version: 1, sceneId: "s", entities: [] });
      host.spawn({
        id: "rune",
        model: "m.glb",
        transform: { position: [1, 0, 2], rotation: [0, 1, 0], scale: [2, 2, 2] },
        visible: false,
      });
      const rune = host.getEntity("rune")!;
      expect(rune.position).toEqual([1, 0, 2]);
      expect(rune.rotation).toEqual([0, 1, 0]);
      expect(rune.scale).toEqual([2, 2, 2]);
      expect(rune.visible).toBe(false);
    });

    it("re-spawning an id replaces the existing entity in place", () => {
      host = makeHost();
      host.loadScene({ version: 1, sceneId: "s", entities: [] });
      host.spawn({ id: "relic", model: "m.glb", transform: { position: [0, 0, 0] } });
      host.spawn({ id: "relic", model: "m.glb", transform: { position: [5, 5, 5] } });
      expect(host.getEntity("relic")!.position).toEqual([5, 5, 5]);
    });

    it("despawns a spawned entity, leaving the rest of the scene intact", () => {
      host = makeHost();
      host.loadScene({
        version: 1,
        sceneId: "s",
        entities: [{ id: "floor", model: "m.glb", transform: { position: [0, 0, 0] } }],
      });
      host.spawn({ id: "treasure", model: "t.glb", transform: { position: [0, 0, 0] } });
      host.despawn("treasure");
      expect(host.getEntity("treasure")).toBeUndefined();
      expect(host.getEntity("floor")).toBeDefined();
    });

    it("ignores a despawn of an entity that was never built", () => {
      host = makeHost();
      host.loadScene({ version: 1, sceneId: "s", entities: [] });
      host.despawn("ghost");
      expect(host.getEntity("ghost")).toBeUndefined();
    });

    it("clears spawned entities on the next loadScene", () => {
      host = makeHost();
      host.loadScene({ version: 1, sceneId: "a", entities: [] });
      host.spawn({ id: "treasure", model: "t.glb", transform: { position: [0, 0, 0] } });
      host.loadScene({ version: 1, sceneId: "b", entities: [] });
      expect(host.getEntity("treasure")).toBeUndefined();
    });
  });
}
