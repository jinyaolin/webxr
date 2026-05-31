import type { Scene, Vec3, Entity } from "../scene-schema/scene-schema.js";
import type { SceneRuntime } from "../interpreter/interpret.js";

/**
 * The full contract an XR scene host must satisfy: build a Layer 1 scene into a
 * live world, then carry out the presentational commands and authoritative
 * intents the interpreter emits. A real client implements this with Babylon +
 * WebXR (the local-command methods backed by NullEngine in CI, the actual GPU
 * render path on-device). Keeping the contract explicit means every layer above
 * it — schema, validator, interpreter — stays fully headless-testable, and the
 * eventual Babylon adapter can be exercised against these same expectations.
 */
export interface XrSceneHost extends SceneRuntime {
  /** Instantiate the scene's declared entities, replacing any current world. */
  loadScene(scene: Scene): void;
  /**
   * Add (or replace) one runtime entity in the current scene — the engine side of
   * a Layer 2 `spawn` the server arbitrated and broadcast. Built exactly like a
   * declared entity (transform + initial visibility), but incrementally: the rest
   * of the scene is untouched.
   */
  spawn(entity: Entity): void;
  /** Remove one runtime entity from the current scene — a broadcast `despawn`. */
  despawn(id: string): void;
}

export interface FakeEntityState {
  id: string;
  position: Vec3;
  /** Euler rotation (radians); resolved to [0,0,0] when the transform omits it. */
  rotation: Vec3;
  /** Per-axis scale; resolved to [1,1,1] when the transform omits it. */
  scale: Vec3;
  visible: boolean;
  /** Animations currently playing on this entity, in start order. */
  animations: { clip: string; loop: boolean }[];
}

/**
 * Runtime-agnostic, in-memory stand-in for the real XR engine. It models just
 * enough observable state to prove the control pipeline end-to-end without a
 * GPU, browser, or headset. When the XR Runtime is locked, a BabylonSceneRuntime
 * backed by NullEngine implements XrSceneHost and reuses the same tests.
 */
export class FakeSceneRuntime implements XrSceneHost {
  private readonly entities = new Map<string, FakeEntityState>();
  /** Every sound the runtime was asked to play, in order. */
  readonly soundsPlayed: { sound: string; volume: number }[] = [];
  /** Scene-change intents handed off to the server, in order. */
  readonly sceneChangeRequests: string[] = [];

  loadScene(scene: Scene): void {
    this.entities.clear();
    for (const entity of scene.entities) this.build(entity);
  }

  spawn(entity: Entity): void {
    this.build(entity);
  }

  despawn(id: string): void {
    this.entities.delete(id);
  }

  private build(entity: Entity): void {
    this.entities.set(entity.id, {
      id: entity.id,
      position: entity.transform.position,
      rotation: entity.transform.rotation ?? [0, 0, 0],
      scale: entity.transform.scale ?? [1, 1, 1],
      visible: entity.visible ?? true,
      animations: [],
    });
  }

  getEntity(id: string): FakeEntityState | undefined {
    return this.entities.get(id);
  }

  playAnim(target: string, clip: string, loop: boolean): void {
    const entity = this.entities.get(target);
    if (entity === undefined) return;
    entity.animations.push({ clip, loop });
  }

  playSound(sound: string, volume: number): void {
    this.soundsPlayed.push({ sound, volume });
  }

  setVisible(target: string, visible: boolean): void {
    const entity = this.entities.get(target);
    if (entity === undefined) return;
    entity.visible = visible;
  }

  sendSceneChangeIntent(sceneId: string): void {
    this.sceneChangeRequests.push(sceneId);
  }
}
