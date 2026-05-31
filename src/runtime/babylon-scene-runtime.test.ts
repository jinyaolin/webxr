import { describe, it, expect, afterEach } from "vitest";
import { NullEngine, Scene as BabylonScene, MeshBuilder, Quaternion } from "@babylonjs/core";
import { BabylonSceneRuntime, type EntityMeshFactory } from "./babylon-scene-runtime.js";
import { runSceneHostContract } from "./scene-host-contract.js";
import type { Scene } from "../scene-schema/scene-schema.js";

// The real-engine adapter must pass the identical XrSceneHost contract the
// in-memory FakeSceneRuntime does.
runSceneHostContract("BabylonSceneRuntime", () => new BabylonSceneRuntime());

// A few white-box checks that prove this is genuinely Babylon's scene graph,
// not a second hand-rolled fake — i.e. that the contract above is backed by a
// real engine (test pyramid tier T2, §5.2).
describe("BabylonSceneRuntime — real engine integration", () => {
  let runtime: BabylonSceneRuntime;
  afterEach(() => runtime.dispose());

  const oneBox: Scene = {
    version: 1,
    sceneId: "s",
    entities: [{ id: "box", model: "box.glb", transform: { position: [1, 2, 3] } }],
  };

  it("creates a real mesh in the Babylon scene graph", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    expect(runtime.hasMesh("box")).toBe(true);
  });


  it("disposes meshes from the scene graph when the world is replaced", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    runtime.loadScene({ version: 1, sceneId: "s2", entities: [] });
    expect(runtime.hasMesh("box")).toBe(false);
  });

  it("drives a real animation on the engine, not just a log entry", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    expect(runtime.runningAnimationCount()).toBe(0);
    runtime.playAnim("box", "spin", true);
    expect(runtime.runningAnimationCount()).toBe(1);
  });

  it("stops running animations when the world is replaced", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    runtime.playAnim("box", "spin", true);
    expect(runtime.runningAnimationCount()).toBe(1);
    runtime.loadScene({ version: 1, sceneId: "s2", entities: [] });
    expect(runtime.runningAnimationCount()).toBe(0);
  });

  it("starts a non-looping animation on the engine too", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    runtime.playAnim("box", "open", false);
    expect(runtime.runningAnimationCount()).toBe(1);
    expect(runtime.getEntity("box")!.animations).toEqual([{ clip: "open", loop: false }]);
  });

  it("stops the prior animatable when a target replays, so they don't leak", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    // Re-triggering playAnim on the same mesh (e.g. a re-armed gaze) must replace
    // the running animatable, not stack a second one onto the scene.
    runtime.playAnim("box", "spin", true);
    runtime.playAnim("box", "spin", true);
    runtime.playAnim("box", "spin", true);
    expect(runtime.runningAnimationCount()).toBe(1);
  });

  it("stops a running animation when its entity is despawned", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    runtime.playAnim("box", "spin", true);
    expect(runtime.runningAnimationCount()).toBe(1);
    runtime.despawn("box");
    expect(runtime.runningAnimationCount()).toBe(0);
  });

  it("stops a running animation when a target is re-spawned in place", () => {
    runtime = new BabylonSceneRuntime();
    runtime.loadScene(oneBox);
    runtime.playAnim("box", "spin", true);
    expect(runtime.runningAnimationCount()).toBe(1);
    // A box→glb re-skin re-spawns the same id; the old animatable must stop.
    runtime.spawn({ id: "box", model: "box.glb", transform: { position: [1, 2, 3] } });
    expect(runtime.runningAnimationCount()).toBe(0);
  });
});

// The on-device seam: a caller (the browser page) owns a real Engine + Scene and
// injects the Scene, so the same mesh/visibility/animation logic runs inside a
// WebGL/WebXR scene with nothing above this layer changing. We stand in a
// NullEngine-backed scene here to keep the proof headless.
describe("BabylonSceneRuntime — injected scene (on-device seam)", () => {
  const oneBox: Scene = {
    version: 1,
    sceneId: "s",
    entities: [{ id: "box", model: "box.glb", transform: { position: [0, 0, 0] } }],
  };

  it("manages meshes inside an injected scene and leaves its lifecycle to the caller", () => {
    const engine = new NullEngine();
    const injected = new BabylonScene(engine);
    try {
      const runtime = new BabylonSceneRuntime(injected);
      runtime.loadScene(oneBox);
      expect(injected.getMeshByName("box")).not.toBeNull();

      // dispose() must NOT tear down a scene the runtime didn't create.
      runtime.dispose();
      expect(injected.isDisposed).toBe(false);
      expect(injected.getMeshByName("box")).not.toBeNull();
    } finally {
      engine.dispose();
    }
  });

  it("stamps metadata.entityId on built and spawned meshes so gaze resolves the real entity", () => {
    const engine = new NullEngine();
    const injected = new BabylonScene(engine);
    try {
      const runtime = new BabylonSceneRuntime(injected);
      const tagOf = (name: string) =>
        (injected.getMeshByName(name)!.metadata as { entityId?: string }).entityId;

      // loadScene-built mesh carries the tag. The browser page's gaze raycast
      // resolves a hit by this tag (not by `name`, which non-entity meshes like
      // VR controller models also carry), so a pick can only ever feed a genuine
      // entity id into the GazeTracker.
      runtime.loadScene(oneBox);
      expect(tagOf("box")).toBe("box");

      // A spawned entity (Layer 2 spawn / box→glb re-skin) is tagged too, and a
      // re-spawn in place re-tags the fresh mesh.
      runtime.spawn({ id: "treasure", model: "t.glb", transform: { position: [0, 0, 0] } });
      expect(tagOf("treasure")).toBe("treasure");
      runtime.spawn({ id: "treasure", model: "t.glb", transform: { position: [1, 1, 1] } });
      expect(tagOf("treasure")).toBe("treasure");

      runtime.dispose();
    } finally {
      engine.dispose();
    }
  });
});

// The glb-instantiation seam: on-device a factory clones a glb already parsed
// from AssetLoader bytes; here we stand in NullEngine spheres tagged with
// metadata so we can prove the runtime adopts the factory's mesh (and renames /
// transforms / disposes it) rather than its own placeholder box. The factory is
// the only thing that changes between "box in CI" and "real glb on device".
describe("BabylonSceneRuntime — EntityMeshFactory seam (glb instantiation)", () => {
  const richScene: Scene = {
    version: 1,
    sceneId: "s",
    entities: [
      {
        id: "relic",
        model: "relic.glb",
        transform: { position: [1, 2, 3], rotation: [0, 1, 0], scale: [2, 2, 2] },
        visible: false,
      },
      { id: "plinth", model: "plinth.glb", transform: { position: [0, 0, 0] } },
    ],
  };

  it("instantiates each entity through the factory and adopts its mesh", () => {
    const engine = new NullEngine();
    const injected = new BabylonScene(engine);
    try {
      const seen: { id: string; sameScene: boolean }[] = [];
      const factory: EntityMeshFactory = (entity, scene) => {
        seen.push({ id: entity.id, sameScene: scene === injected });
        const mesh = MeshBuilder.CreateSphere(`glb:${entity.id}`, { diameter: 1 }, scene);
        mesh.metadata = { fromFactory: true };
        return mesh;
      };
      const runtime = new BabylonSceneRuntime(injected, factory);
      runtime.loadScene(richScene);

      // Consulted once per entity, in order, with the runtime's own scene.
      expect(seen).toEqual([
        { id: "relic", sameScene: true },
        { id: "plinth", sameScene: true },
      ]);

      // The factory's mesh is adopted: addressable by entity id (not the
      // factory's own name), still carrying the factory's tag, and additionally
      // stamped with the runtime's `entityId` gaze tag (merged, not clobbered).
      const relic = injected.getMeshByName("relic");
      expect(relic).not.toBeNull();
      expect(relic!.metadata).toEqual({ fromFactory: true, entityId: "relic" });
      expect(injected.getMeshByName("glb:relic")).toBeNull();

      // The runtime owns transform + visibility no matter where the mesh came from.
      const state = runtime.getEntity("relic")!;
      expect(state.position).toEqual([1, 2, 3]);
      expect(state.rotation).toEqual([0, 1, 0]);
      expect(state.scale).toEqual([2, 2, 2]);
      expect(state.visible).toBe(false);

      runtime.dispose();
    } finally {
      engine.dispose();
    }
  });

  it("falls back to a placeholder box when the factory returns undefined", () => {
    const engine = new NullEngine();
    const injected = new BabylonScene(engine);
    try {
      // Real glb for relic; plinth's bytes "aren't loaded yet" → undefined.
      const factory: EntityMeshFactory = (entity, scene) => {
        if (entity.id !== "relic") return undefined;
        const mesh = MeshBuilder.CreateSphere("glb:relic", { diameter: 1 }, scene);
        mesh.metadata = { fromFactory: true };
        return mesh;
      };
      const runtime = new BabylonSceneRuntime(injected, factory);
      runtime.loadScene(richScene);

      // relic came from the factory (its tag preserved, plus the entityId tag)…
      expect(injected.getMeshByName("relic")!.metadata).toEqual({
        fromFactory: true,
        entityId: "relic",
      });
      // …while plinth is a runtime-built placeholder box: no factory tag, but it
      // still gets the runtime's entityId gaze tag.
      const plinth = injected.getMeshByName("plinth");
      expect(plinth).not.toBeNull();
      expect(plinth!.metadata).toEqual({ entityId: "plinth" });

      runtime.dispose();
    } finally {
      engine.dispose();
    }
  });

  it("disposes factory-built meshes when the world is replaced", () => {
    const engine = new NullEngine();
    const injected = new BabylonScene(engine);
    try {
      const factory: EntityMeshFactory = (entity, scene) =>
        MeshBuilder.CreateSphere(`glb:${entity.id}`, { diameter: 1 }, scene);
      const runtime = new BabylonSceneRuntime(injected, factory);
      runtime.loadScene(richScene);
      expect(injected.getMeshByName("relic")).not.toBeNull();

      runtime.loadScene({ version: 1, sceneId: "s2", entities: [] });
      expect(injected.getMeshByName("relic")).toBeNull();
      expect(injected.getMeshByName("plinth")).toBeNull();

      runtime.dispose();
    } finally {
      engine.dispose();
    }
  });

  it("clears a factory mesh's rotationQuaternion so the declared Euler rotation wins", () => {
    const engine = new NullEngine();
    const injected = new BabylonScene(engine);
    try {
      // A glb-style mesh arriving pre-oriented via a quaternion (as the glTF
      // loader produces). Without clearing it, Babylon would render THIS and
      // ignore the declared Euler rotation the runtime assigns.
      const factory: EntityMeshFactory = (_entity, scene) => {
        const mesh = MeshBuilder.CreateBox("glb-root", { size: 1 }, scene);
        mesh.rotationQuaternion = Quaternion.RotationYawPitchRoll(1, 0.5, 0.25);
        return mesh;
      };
      const runtime = new BabylonSceneRuntime(injected, factory);
      runtime.loadScene({
        version: 1,
        sceneId: "s",
        entities: [
          { id: "box", model: "x.glb", transform: { position: [0, 0, 0], rotation: [0.1, 0.2, 0.3] } },
        ],
      });

      // The quaternion is cleared, so the Euler rotation is authoritative — both
      // on the mesh itself and through the contract's getEntity.
      const mesh = injected.getMeshByName("box")!;
      expect(mesh.rotationQuaternion).toBeNull();
      expect([mesh.rotation.x, mesh.rotation.y, mesh.rotation.z]).toEqual([0.1, 0.2, 0.3]);
      expect(runtime.getEntity("box")?.rotation).toEqual([0.1, 0.2, 0.3]);

      runtime.dispose();
    } finally {
      engine.dispose();
    }
  });
});
