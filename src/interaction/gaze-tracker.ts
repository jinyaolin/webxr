import type { RuntimeEvent } from "../interpreter/interpret.js";

/**
 * Stateful gaze-dwell detector — the headless brain behind the page's render-loop
 * gaze reticle. Each frame the page reports what the reticle is currently on (an
 * entity id, or `undefined` for empty space) plus the elapsed `dt`; the tracker
 * accumulates dwell time on that target and emits a single `gaze` RuntimeEvent the
 * instant the dwell threshold is crossed, then stays quiet until the gaze leaves
 * and returns. That one-shot-per-dwell behaviour is the whole point: feeding the
 * interpreter a fresh `gaze` event every frame would re-fire the trigger's actions
 * (restarting an animation from frame 0 on every render), so the "fire once" guard
 * has to live in something stateful — here — while the interpreter keeps owning the
 * actual threshold comparison.
 *
 * The dwell threshold per entity is injected (`dwellSeconds`) so this module stays
 * scene-agnostic: the page derives thresholds from the current scene's `gaze`
 * triggers and hands them in. Entities without a gaze trigger return `Infinity`, so
 * the reticle can rest on the floor or a wall forever and nothing fires. Time is
 * injected as `dt`, so the whole thing is deterministic and unit-testable with no
 * clock and no headset (test pyramid T1, §5.2).
 */
export class GazeTracker {
  private target: string | undefined;
  private held = 0;
  private fired = false;

  /**
   * @param dwellSeconds threshold for an entity (seconds the gaze must hold before
   *   firing). Return `0` to fire on the first accumulating frame, `Infinity` (or
   *   any never-reached value) for entities that have no gaze trigger.
   */
  constructor(private readonly dwellSeconds: (entityId: string) => number) {}

  /**
   * Advance one frame. `target` is the entity the reticle is on (or `undefined`).
   * Returns the `gaze` event to dispatch when dwell is first satisfied, otherwise
   * an empty array.
   */
  update(target: string | undefined, dt: number): RuntimeEvent[] {
    // Reticle moved to a different entity (or off everything): start a fresh dwell.
    if (target !== this.target) {
      this.target = target;
      this.held = 0;
      this.fired = false;
      return [];
    }
    // Resting on empty space, or already fired this dwell session: nothing to do.
    if (target === undefined || this.fired) return [];

    this.held += dt;
    if (this.held < this.dwellSeconds(target)) return [];

    this.fired = true;
    return [{ type: "gaze", entityId: target, heldSeconds: this.held }];
  }

  /** Forget the current gaze (e.g. on scene change), so the next frame re-arms. */
  reset(): void {
    this.target = undefined;
    this.held = 0;
    this.fired = false;
  }
}
