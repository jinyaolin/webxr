import {
  Engine,
  Scene as BabylonScene,
  ArcRotateCamera,
  Vector3,
  HemisphericLight,
  MeshBuilder,
  StandardMaterial,
  Color3,
} from "@babylonjs/core";
import type {
  WebXRDefaultExperience,
  WebXRDefaultExperienceOptions,
  Node,
  Mesh,
} from "@babylonjs/core";
import { BabylonSceneRuntime } from "../src/runtime/babylon-scene-runtime.js";
import type { EntityMeshFactory } from "../src/runtime/babylon-scene-runtime.js";
import type { Vec3 } from "../src/scene-schema/scene-schema.js";

/**
 * The on-device half of the `XrSceneHost` seam: a real WebGL/WebXR Babylon stack
 * (engine, camera, light, render loop, default WebXR experience) into which we
 * inject a `BabylonSceneRuntime`. Everything above the seam — schema → validate →
 * interpret → apply → the room client — is byte-for-byte the same code the
 * headless `NullEngine` tests drive; only the engine underneath changes.
 */
export class SceneView {
  readonly engine: Engine;
  readonly scene: BabylonScene;
  readonly runtime: BabylonSceneRuntime;
  private xr: WebXRDefaultExperience | undefined;
  private sessionActive = false;
  /** One marker mesh per remote playerId (FR-X4 remote-avatar rendering). */
  private readonly avatars = new Map<string, Mesh>();

  constructor(canvas: HTMLCanvasElement, meshFactory?: EntityMeshFactory) {
    this.engine = new Engine(canvas, true, { preserveDrawingBuffer: true, stencil: true });
    this.scene = new BabylonScene(this.engine);

    const camera = new ArcRotateCamera(
      "camera",
      -Math.PI / 2,
      Math.PI / 2.4,
      6,
      new Vector3(0, 0.5, -1),
      this.scene,
    );
    camera.attachControl(canvas, true);
    new HemisphericLight("light", new Vector3(0.3, 1, 0.2), this.scene);

    // Inject our scene so the runtime manages meshes inside this live engine. The
    // optional factory swaps placeholder boxes for real glb geometry (clones of
    // templates parsed from AssetLoader bytes); omit it and every entity is a box.
    this.runtime = new BabylonSceneRuntime(this.scene, meshFactory);

    this.engine.runRenderLoop(() => this.scene.render());
    window.addEventListener("resize", () => this.engine.resize());
  }

  /**
   * The entity id the head-gaze currently rests on, or `undefined` for empty
   * space. We cast the active camera's forward ray (works for both the desktop
   * `ArcRotateCamera` and the in-VR `WebXRCamera` head pose) and resolve the hit
   * to an entity id via the mesh's `metadata.entityId` tag (walking up parents,
   * since a glb load can nest the pickable geometry under a tagged root). We
   * deliberately do NOT trust `pickedMesh.name`: the scene also holds non-entity
   * meshes — VR controller models, the default XR experience's helpers — whose
   * names would otherwise feed a fake id into the GazeTracker and fire phantom
   * dwell triggers. Only meshes the runtime stamped count as gaze targets.
   * Stateless: the dwell accounting lives in `GazeTracker`.
   */
  gazeTarget(): string | undefined {
    const camera = this.scene.activeCamera;
    if (camera === null) return undefined;
    const pick = this.scene.pickWithRay(camera.getForwardRay());
    for (let node: Node | null = pick?.pickedMesh ?? null; node !== null; node = node.parent) {
      const entityId = (node.metadata as { entityId?: unknown } | null)?.entityId;
      if (typeof entityId === "string") return entityId;
    }
    return undefined;
  }

  /**
   * The active camera's world position as a Vec3 — the local player's head pose.
   * The page samples this throttled (a few Hz, NOT per-frame: spec §3.2 keeps
   * high-frequency sync off the WS path) and reports it to the server as a `move`
   * (FR-X4). Works for both the desktop `ArcRotateCamera` (its computed orbit
   * position) and the in-VR `WebXRCamera` (the real head position).
   */
  cameraPosition(): Vec3 {
    const camera = this.scene.activeCamera;
    if (camera === null) return [0, 0, 0];
    const p = camera.position;
    return [p.x, p.y, p.z];
  }

  /**
   * Render the other players as simple avatar markers (FR-X4 remote-avatar
   * rendering), driven from the client's `remotePlayers` pose map: create a
   * sphere on first sight, move it on update, dispose it when a player drops out
   * of the map. Presentation only — these markers are NOT runtime entities (no
   * `metadata.entityId` tag), so head-gaze never resolves to them and a scene
   * switch (which disposes entity meshes) leaves them untouched, mirroring how
   * remote avatars belong to presence, not the scene graph.
   */
  syncRemoteAvatars(poses: ReadonlyMap<string, Vec3>): void {
    // Dispose markers for players no longer present.
    for (const [id, mesh] of this.avatars) {
      if (!poses.has(id)) {
        mesh.dispose();
        this.avatars.delete(id);
      }
    }
    // Create-or-move a marker for each remote pose.
    for (const [id, pose] of poses) {
      let mesh = this.avatars.get(id);
      if (mesh === undefined) {
        mesh = MeshBuilder.CreateSphere(`avatar:${id}`, { diameter: 0.4 }, this.scene);
        const material = new StandardMaterial(`avatar-mat:${id}`, this.scene);
        material.emissiveColor = new Color3(0.2, 0.7, 0.9);
        mesh.material = material;
        this.avatars.set(id, mesh);
      }
      mesh.position.set(pose[0], pose[1], pose[2]);
    }
  }

  /** Whether an immersive-vr session can be entered (true under IWER / on Quest). */
  async xrSupported(): Promise<boolean> {
    return (await navigator.xr?.isSessionSupported?.("immersive-vr")) === true;
  }

  /**
   * Lazily build Babylon's default WebXR experience and enter immersive-vr.
   * `options` is forwarded to `createDefaultXRExperienceAsync` — production
   * leaves it empty (controller meshes stream from the CDN on a real headset);
   * the headless CI gate passes `doNotLoadControllerMeshes` to stay network-free.
   */
  async enterXR(options: WebXRDefaultExperienceOptions = {}): Promise<void> {
    if (this.xr === undefined) {
      this.xr = await this.scene.createDefaultXRExperienceAsync(options);
      // Catch ends we didn't initiate (e.g. the user removes the headset) so the
      // flag stays honest. Under IWER emulation this may not fire — that's fine,
      // our explicit `exitXR` already clears it.
      this.xr.baseExperience.sessionManager.onXRSessionEnded.add(() => {
        this.sessionActive = false;
      });
    }
    await this.xr.baseExperience.enterXRAsync("immersive-vr", "local-floor");
    this.sessionActive = true;
  }

  /** Whether an immersive session is currently active. */
  get inImmersiveSession(): boolean {
    return this.sessionActive;
  }

  /**
   * End the immersive session if one is active. Tearing the engine down while a
   * session is still running makes Babylon's `end` handler fire against a
   * disposed scene, so callers should exit first. Idempotent: the flag flips
   * synchronously, so a second call (or the teardown finally) is a no-op rather
   * than a double `end()` that would reject. We intentionally don't wait on
   * `onXRSessionEnded` — under IWER it may never fire, which would deadlock.
   */
  async exitXR(): Promise<void> {
    if (!this.sessionActive || this.xr === undefined) return;
    this.sessionActive = false;
    await this.xr.baseExperience.exitXRAsync();
  }

  dispose(): void {
    this.engine.stopRenderLoop();
    this.scene.dispose();
    this.engine.dispose();
  }
}
