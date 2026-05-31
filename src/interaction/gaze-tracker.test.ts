import { describe, it, expect } from "vitest";
import { GazeTracker } from "./gaze-tracker.js";

/**
 * Dwell thresholds for the tests: only "relic" is gaze-reactive (1.5s); every
 * other target is treated as having no gaze trigger, so it should never fire.
 */
const dwell = (id: string): number => (id === "relic" ? 1.5 : Infinity);

/**
 * The frame the reticle first lands on a target only *arms* the dwell (held
 * stays 0; that frame's dt is discarded because we don't know how long the
 * reticle was really there). Accumulation begins on the following frame.
 */
describe("GazeTracker", () => {
  it("emits nothing while dwell is still under the threshold", () => {
    const tracker = new GazeTracker(dwell);
    expect(tracker.update("relic", 0.5)).toEqual([]); // arm
    expect(tracker.update("relic", 0.5)).toEqual([]); // held 0.5
    expect(tracker.update("relic", 0.4)).toEqual([]); // held 0.9, still < 1.5
  });

  it("fires exactly once when accumulated dwell crosses the threshold", () => {
    const tracker = new GazeTracker(dwell);
    expect(tracker.update("relic", 1.0)).toEqual([]); // arm
    expect(tracker.update("relic", 1.0)).toEqual([]); // held 1.0, < 1.5
    // Crossing 1.5s on this frame fires, reporting total accumulated time.
    expect(tracker.update("relic", 0.6)).toEqual([
      { type: "gaze", entityId: "relic", heldSeconds: 1.6 },
    ]);
    // Staying on the same target must NOT re-fire (one-shot per dwell).
    expect(tracker.update("relic", 1.0)).toEqual([]);
    expect(tracker.update("relic", 5.0)).toEqual([]);
  });

  it("re-arms and fires again after the gaze leaves and returns", () => {
    const tracker = new GazeTracker(dwell);
    expect(tracker.update("relic", 1.0)).toEqual([]); // arm
    expect(tracker.update("relic", 1.0)).toEqual([]); // held 1.0
    expect(tracker.update("relic", 0.6)).toEqual([
      { type: "gaze", entityId: "relic", heldSeconds: 1.6 },
    ]);
    // Look away (empty space) — resets the dwell session.
    expect(tracker.update(undefined, 1.0)).toEqual([]);
    // Returning to the relic re-arms, accumulates from zero, and fires again.
    expect(tracker.update("relic", 1.0)).toEqual([]); // arm
    expect(tracker.update("relic", 1.0)).toEqual([]); // held 1.0
    expect(tracker.update("relic", 0.6)).toEqual([
      { type: "gaze", entityId: "relic", heldSeconds: 1.6 },
    ]);
  });

  it("resets accumulation when the reticle moves to a different entity", () => {
    const tracker = new GazeTracker(dwell);
    // Build up dwell on a non-reactive target, then jump to the relic.
    expect(tracker.update("pedestal", 1.0)).toEqual([]); // arm pedestal
    expect(tracker.update("pedestal", 1.0)).toEqual([]); // held 1.0 on pedestal
    expect(tracker.update("relic", 1.0)).toEqual([]); // arm relic (held reset to 0)
    expect(tracker.update("relic", 1.0)).toEqual([]); // held 1.0 on relic
    // Only 1.0s has accrued on the relic since the switch, not 2.0s.
    expect(tracker.update("relic", 0.6)).toEqual([
      { type: "gaze", entityId: "relic", heldSeconds: 1.6 },
    ]);
  });

  it("never fires for an entity with no gaze trigger (Infinity threshold)", () => {
    const tracker = new GazeTracker(dwell);
    expect(tracker.update("floor", 100)).toEqual([]); // arm
    expect(tracker.update("floor", 1000)).toEqual([]); // held 1000, still < Infinity
  });

  it("emits nothing while resting on empty space", () => {
    const tracker = new GazeTracker(dwell);
    expect(tracker.update(undefined, 1.0)).toEqual([]);
    expect(tracker.update(undefined, 1.0)).toEqual([]);
  });

  it("fires on the first accumulating frame when the threshold is 0", () => {
    const tracker = new GazeTracker(() => 0);
    // The frame that lands on the target only arms it (held still 0); the next
    // frame accumulates dt and immediately satisfies a 0 threshold.
    expect(tracker.update("button", 0.016)).toEqual([]);
    expect(tracker.update("button", 0.016)).toEqual([
      { type: "gaze", entityId: "button", heldSeconds: 0.016 },
    ]);
  });

  it("reset() forgets the current gaze so the next frame re-arms", () => {
    const tracker = new GazeTracker(dwell);
    expect(tracker.update("relic", 1.0)).toEqual([]); // arm
    expect(tracker.update("relic", 1.0)).toEqual([]); // held 1.0
    expect(tracker.update("relic", 0.6)).toEqual([
      { type: "gaze", entityId: "relic", heldSeconds: 1.6 },
    ]);
    tracker.reset();
    // After reset, the same target is treated as freshly entered: arm, then
    // accumulate from zero and fire again.
    expect(tracker.update("relic", 1.0)).toEqual([]); // arm
    expect(tracker.update("relic", 1.0)).toEqual([]); // held 1.0
    expect(tracker.update("relic", 0.6)).toEqual([
      { type: "gaze", entityId: "relic", heldSeconds: 1.6 },
    ]);
  });
});
