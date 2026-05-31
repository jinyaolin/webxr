import {
  NullEngine,
  Scene as BabylonScene,
  MeshBuilder,
  Vector3,
  Animation,
  Logger,
} from "@babylonjs/core";
import type { AbstractMesh } from "@babylonjs/core";
import type { Scene, Entity } from "../scene-schema/scene-schema.js";
import type {
  ObservableSceneHost,
  RuntimeEntityState,
} from "./scene-host-contract.js";

/**
 * Babylon.js implementation of XrSceneHost, backed by `NullEngine` (test pyramid
 * tier T2, §5.2). NullEngine is Babylon's headless engine: it runs the real scene
 * graph — meshes, transforms, visibility, the animation system — with no GPU,
 * canvas, or browser, so the same `runSceneHostContract` suite that pins down the
 * in-memory `FakeSceneRuntime` also pins down a *real* engine here, in CI.
 *
 * On-device the same class swaps `NullEngine` for a WebGL/WebXR `Engine` and the
 * placeholder boxes below for glb loads (asset pipeline, §3.3) — nothing else in
 * the schema → validate → interpret → apply chain above this seam changes. Two
 * constructor seams enable that swap:
 *   - the optional `scene` argument: pass a `Scene` backed by a real `Engine` (the
 *     browser page owns engine/camera/light/render-loop/WebXR) and this runtime
 *     just manages meshes inside it; omit it and we self-host a headless
 *     `NullEngine` (the CI path). When a scene is injected the caller owns
 *     teardown, so `dispose()` is a no-op — we only dispose what we created.
 *   - the optional {@link EntityMeshFactory}: the injection point for real glb
 *     geometry. On-device the page supplies a factory that clones a glb already
 *     parsed from `AssetLoader` bytes; it returns `undefined` to fall back to the
 *     box (the model hasn't downloaded yet). Omit it — CI and the default path —
 *     and every entity is a placeholder box. Either way the runtime owns the
 *     transform, visibility, naming and lifecycle of whatever mesh comes back, so
 *     nothing above this seam can tell a box from a glb.
 *
 * What is faithfully modelled vs. stubbed:
 *   - **entities / transforms / visibility / animations** → real Babylon objects.
 *     With no factory we can't load the named glb in CI (no asset bytes), so each
 *     entity is a placeholder box at the declared transform; `playAnim` synthesises
 *     a real Animation and starts it on the engine (observable via the scene's animatables).
 *   - **sound** → recorded, not played: audio needs a real AudioContext, which is
 *     out of scope for the scene-graph tier (it's a §5.2 T3/T4 concern).
 *   - **scene-change intents** → recorded for the server channel, never applied
 *     locally (authoritative-state routing, §3.2.1).
 */

// Quiet Babylon's per-engine info banner; warnings/errors still surface.
Logger.LogLevels = Logger.WarningLogLevel;

const ANIM_FPS = 30;
const ANIM_END_FRAME = 30;

/**
 * Builds the engine mesh for one entity — the seam through which on-device code
 * injects real glb geometry (typically a clone of a glb template already parsed
 * from {@link AssetLoader} bytes) in place of the default placeholder box. Return
 * `undefined` to fall back to the box, e.g. when the model's bytes aren't
 * downloaded yet. The runtime owns the returned mesh's name, transform,
 * visibility and disposal, so the factory only has to produce geometry.
 */
export type EntityMeshFactory = (
  entity: Scene["entities"][number],
  scene: BabylonScene,
) => AbstractMesh | undefined;

export class BabylonSceneRuntime implements ObservableSceneHost {
  /** Engine we created and must tear down; undefined when a scene is injected. */
  private readonly ownedEngine: NullEngine | undefined;
  private readonly scene: BabylonScene;
  /** Injected glb mesh factory; undefined means every entity is a placeholder box. */
  private readonly instantiate: EntityMeshFactory | undefined;
  private readonly meshes = new Map<string, AbstractMesh>();
  private readonly animations = new Map<string, { clip: string; loop: boolean }[]>();

  readonly soundsPlayed: { sound: string; volume: number }[] = [];
  readonly sceneChangeRequests: string[] = [];

  constructor(scene?: BabylonScene, instantiate?: EntityMeshFactory) {
    if (scene !== undefined) {
      this.scene = scene;
      this.ownedEngine = undefined;
    } else {
      this.ownedEngine = new NullEngine();
      this.scene = new BabylonScene(this.ownedEngine);
    }
    this.instantiate = instantiate;
  }

  loadScene(scene: Scene): void {
    this.scene.stopAllAnimations();
    for (const mesh of this.meshes.values()) mesh.dispose();
    this.meshes.clear();
    this.animations.clear();
    for (const entity of scene.entities) this.build(entity);
  }

  spawn(entity: Entity): void {
    this.build(entity);
  }

  despawn(id: string): void {
    const mesh = this.meshes.get(id);
    if (mesh === undefined) return;
    // Stop any animatable driving this mesh before disposing, so removing a
    // spinning entity doesn't leave its animation running on the scene.
    this.scene.stopAnimation(mesh);
    mesh.dispose();
    this.meshes.delete(id);
    this.animations.delete(id);
  }

  /** Build one entity's mesh into the live scene (shared by loadScene and spawn). */
  private build(entity: Entity): void {
    // A re-spawn of an existing id replaces its mesh; stop any animatable on the
    // old mesh and dispose it so the engine leaks neither geometry nor a running
    // animation. (loadScene already stopped everything and cleared the map.)
    const existing = this.meshes.get(entity.id);
    if (existing !== undefined) {
      this.scene.stopAnimation(existing);
      existing.dispose();
    }
    // The factory supplies real glb geometry when it can; otherwise (no factory,
    // or bytes not yet loaded) we render a placeholder box. The runtime owns
    // placement and lifecycle regardless of which mesh came back.
    const mesh =
      this.instantiate?.(entity, this.scene) ??
      MeshBuilder.CreateBox(entity.id, { size: 1 }, this.scene);
    // A glb root arrives under its own name; rename so the mesh is addressable
    // by entity id (getEntity, setVisible all key on it).
    mesh.name = entity.id;
    // Also stamp the entity id into `metadata` — the authoritative tag for gaze
    // picking. A glb load can introduce extra child meshes (and the scene holds
    // non-entity meshes too: VR controller models, the camera's pick helpers),
    // so resolving a raycast hit by `name` alone could feed a fake id into the
    // GazeTracker. The browser page walks a picked mesh (and its parents) to this
    // tag to recover the real entity id, ignoring untagged meshes entirely.
    mesh.metadata = { ...((mesh.metadata as Record<string, unknown> | null) ?? {}), entityId: entity.id };
    const t = entity.transform;
    mesh.position = new Vector3(...t.position);
    // A glb-derived mesh can arrive with a `rotationQuaternion` set (the glTF
    // loader orients nodes via quaternions). Babylon then derives the world
    // matrix from THAT and silently ignores the Euler `mesh.rotation` we assign
    // below — so the declared rotation would not render, and the contract's
    // getEntity (which reads back `mesh.rotation`, the value we set) wouldn't
    // even catch the discrepancy. Clear it so our declared Euler transform is
    // always authoritative: the seam's contract is that the runtime owns the
    // transform and the factory only supplies geometry. (For a box, or a glb
    // whose quaternion is already null, this is a harmless no-op.)
    mesh.rotationQuaternion = null;
    // Babylon's mesh defaults already match our identity (rotation 0, scale 1),
    // so an omitted transform field needs no assignment.
    if (t.rotation !== undefined) mesh.rotation = new Vector3(...t.rotation);
    if (t.scale !== undefined) mesh.scaling = new Vector3(...t.scale);
    mesh.isVisible = entity.visible ?? true;
    this.meshes.set(entity.id, mesh);
    this.animations.set(entity.id, []);
  }

  playAnim(target: string, clip: string, loop: boolean): void {
    const mesh = this.meshes.get(target);
    if (mesh === undefined) return;

    // Stop any animatable already driving this mesh before starting a new one.
    // `beginAnimation` spins up a fresh animatable each call and reassigning
    // `mesh.animations` only drops the reference — the old animatable keeps
    // running — so without this a re-triggered playAnim (e.g. a re-armed gaze on
    // the relic) would leak animatables and inflate `runningAnimationCount`.
    this.scene.stopAnimation(mesh);

    const anim = new Animation(
      clip,
      "rotation.y",
      ANIM_FPS,
      Animation.ANIMATIONTYPE_FLOAT,
      loop ? Animation.ANIMATIONLOOPMODE_CYCLE : Animation.ANIMATIONLOOPMODE_CONSTANT,
    );
    anim.setKeys([
      { frame: 0, value: 0 },
      { frame: ANIM_END_FRAME, value: Math.PI * 2 },
    ]);
    mesh.animations = [anim];
    this.scene.beginAnimation(mesh, 0, ANIM_END_FRAME, loop);

    this.animations.get(target)!.push({ clip, loop });
  }

  playSound(sound: string, volume: number): void {
    this.soundsPlayed.push({ sound, volume });
  }

  setVisible(target: string, visible: boolean): void {
    const mesh = this.meshes.get(target);
    if (mesh === undefined) return;
    mesh.isVisible = visible;
  }

  sendSceneChangeIntent(sceneId: string): void {
    this.sceneChangeRequests.push(sceneId);
  }

  getEntity(id: string): RuntimeEntityState | undefined {
    const mesh = this.meshes.get(id);
    if (mesh === undefined) return undefined;
    const p = mesh.position;
    const r = mesh.rotation;
    const s = mesh.scaling;
    return {
      id,
      position: [p.x, p.y, p.z],
      rotation: [r.x, r.y, r.z],
      scale: [s.x, s.y, s.z],
      visible: mesh.isVisible,
      // Populated alongside the mesh in loadScene, so it always exists here.
      animations: this.animations.get(id)!,
    };
  }

  /** Whether the real Babylon scene graph currently holds a mesh for `id`. */
  hasMesh(id: string): boolean {
    return this.scene.getMeshByName(id) !== null;
  }

  /** How many animations the engine is currently driving (proves real playback). */
  runningAnimationCount(): number {
    return this.scene.animatables.length;
  }

  dispose(): void {
    // Only tear down what we created. For an injected scene the caller (the
    // browser page) owns the engine/scene lifecycle, so disposing here would
    // yank a live render target out from under it.
    if (this.ownedEngine === undefined) return;
    this.scene.dispose();
    this.ownedEngine.dispose();
  }
}
