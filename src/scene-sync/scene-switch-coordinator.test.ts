import { describe, it, expect } from "vitest";
import {
  reduce,
  initialRoomState,
  SceneSwitchCoordinator,
  type RoomState,
  type PreparingState,
} from "./scene-switch-coordinator.js";

function preparing(state: RoomState): PreparingState {
  if (state.phase !== "preparing") throw new Error("expected preparing phase");
  return state;
}

describe("reduce — requestSwitch", () => {
  it("broadcasts prepareScene and enters preparing from idle", () => {
    const result = reduce(initialRoomState("room-1"), {
      type: "requestSwitch",
      toScene: "room-2",
      players: ["a", "b"],
      deadline: 1000,
    });
    expect(result.broadcasts).toEqual([
      { type: "prepareScene", scene: "room-2", players: ["a", "b"] },
    ]);
    const state = preparing(result.state);
    expect(state.toScene).toBe("room-2");
    expect(state.expected).toEqual(["a", "b"]);
    expect(state.ready).toEqual([]);
    expect(state.deadline).toBe(1000);
  });

  it("ignores a new switch request while one is already in flight", () => {
    const inFlight: RoomState = {
      phase: "preparing",
      currentScene: "room-1",
      toScene: "room-2",
      expected: ["a"],
      ready: [],
      deadline: 1000,
    };
    const result = reduce(inFlight, {
      type: "requestSwitch",
      toScene: "room-3",
      players: ["a"],
      deadline: 2000,
    });
    expect(result.broadcasts).toEqual([]);
    expect(result.state).toBe(inFlight);
  });

  it("is a no-op when switching to the scene already loaded", () => {
    const result = reduce(initialRoomState("room-1"), {
      type: "requestSwitch",
      toScene: "room-1",
      players: ["a"],
      deadline: 1000,
    });
    expect(result.broadcasts).toEqual([]);
    expect(result.state.phase).toBe("idle");
  });

  it("commits immediately when no players need to prepare", () => {
    const result = reduce(initialRoomState("room-1"), {
      type: "requestSwitch",
      toScene: "room-2",
      players: [],
      deadline: 1000,
    });
    expect(result.broadcasts).toEqual([{ type: "commitScene", scene: "room-2" }]);
    expect(result.state).toEqual({ phase: "idle", currentScene: "room-2" });
  });

  it("de-duplicates repeated player ids", () => {
    const result = reduce(initialRoomState("room-1"), {
      type: "requestSwitch",
      toScene: "room-2",
      players: ["a", "a", "b"],
      deadline: 1000,
    });
    expect(preparing(result.state).expected).toEqual(["a", "b"]);
  });
});

describe("reduce — playerJoined", () => {
  const base: PreparingState = {
    phase: "preparing",
    currentScene: "room-1",
    toScene: "room-2",
    expected: ["a", "b"],
    ready: ["a"],
    deadline: 1000,
  };

  it("ignores a joiner when no switch is in progress", () => {
    const idle = initialRoomState("room-1");
    const result = reduce(idle, { type: "playerJoined", playerId: "c" });
    expect(result.broadcasts).toEqual([]);
    expect(result.state).toBe(idle);
  });

  it("folds a mid-handshake joiner into expected and tells them to prepare", () => {
    const result = reduce(base, { type: "playerJoined", playerId: "c" });
    expect(result.broadcasts).toEqual([
      { type: "prepareScene", scene: "room-2", players: ["c"] },
    ]);
    const state = preparing(result.state);
    expect(state.expected).toEqual(["a", "b", "c"]);
    // Existing readiness is untouched; the switch does NOT commit early.
    expect(state.ready).toEqual(["a"]);
  });

  it("re-issues prepare without double-tracking a player already in the switch", () => {
    const result = reduce(base, { type: "playerJoined", playerId: "b" });
    expect(result.broadcasts).toEqual([
      { type: "prepareScene", scene: "room-2", players: ["b"] },
    ]);
    expect(preparing(result.state).expected).toEqual(["a", "b"]);
  });

  it("re-arms a reconnecting player by dropping their stale ready", () => {
    // 'a' had already reported ready, then dropped and rejoined mid-handshake.
    // Their old ready must be cleared so the room re-awaits a fresh ready — else
    // it could commit while 'a' is still rebuilding the scene.
    const result = reduce(base, { type: "playerJoined", playerId: "a" });
    const state = preparing(result.state);
    expect(state.expected).toEqual(["a", "b"]);
    expect(state.ready).toEqual([]); // 'a' re-armed
    expect(result.broadcasts).toEqual([
      { type: "prepareScene", scene: "room-2", players: ["a"] },
    ]);
  });

  it("does not let a re-armed reconnecter's stale ready commit the switch early", () => {
    // expected a,b; both already ready would commit — but 'b' reconnects, which
    // clears its ready. The room must NOT commit until 'b' reports ready again.
    const bothReady: PreparingState = { ...base, ready: ["a", "b"] };
    const rejoined = reduce(bothReady, { type: "playerJoined", playerId: "b" });
    expect(rejoined.state.phase).toBe("preparing");
    expect(preparing(rejoined.state).ready).toEqual(["a"]);
    const bReady = reduce(rejoined.state, { type: "playerReady", playerId: "b", scene: "room-2" });
    expect(bReady.broadcasts).toEqual([{ type: "commitScene", scene: "room-2" }]);
  });

  it("makes the room wait for the new joiner before committing", () => {
    // a, b would have committed on b's ready — but c joined mid-flight.
    const joined = reduce(base, { type: "playerJoined", playerId: "c" });
    const bReady = reduce(joined.state, { type: "playerReady", playerId: "b", scene: "room-2" });
    expect(bReady.broadcasts).toEqual([]);
    expect(bReady.state.phase).toBe("preparing");
    // Only once the latecomer is also ready does the room commit together.
    const cReady = reduce(bReady.state, { type: "playerReady", playerId: "c", scene: "room-2" });
    expect(cReady.broadcasts).toEqual([{ type: "commitScene", scene: "room-2" }]);
    expect(cReady.state).toEqual({ phase: "idle", currentScene: "room-2" });
  });
});

describe("reduce — playerReady", () => {
  const base: PreparingState = {
    phase: "preparing",
    currentScene: "room-1",
    toScene: "room-2",
    expected: ["a", "b"],
    ready: [],
    deadline: 1000,
  };

  it("records readiness without committing while players remain", () => {
    const result = reduce(base, { type: "playerReady", playerId: "a", scene: "room-2" });
    expect(result.broadcasts).toEqual([]);
    expect(preparing(result.state).ready).toEqual(["a"]);
  });

  it("commits once the last expected player reports ready", () => {
    const partial = reduce(base, { type: "playerReady", playerId: "a", scene: "room-2" });
    const result = reduce(partial.state, {
      type: "playerReady",
      playerId: "b",
      scene: "room-2",
    });
    expect(result.broadcasts).toEqual([{ type: "commitScene", scene: "room-2" }]);
    expect(result.state).toEqual({ phase: "idle", currentScene: "room-2" });
  });

  it("ignores readiness reported for a different scene", () => {
    const result = reduce(base, { type: "playerReady", playerId: "a", scene: "room-9" });
    expect(result.state).toBe(base);
  });

  it("ignores readiness from a player not part of the switch", () => {
    const result = reduce(base, { type: "playerReady", playerId: "z", scene: "room-2" });
    expect(result.state).toBe(base);
  });

  it("ignores a duplicate ready report", () => {
    const once = reduce(base, { type: "playerReady", playerId: "a", scene: "room-2" });
    const twice = reduce(once.state, { type: "playerReady", playerId: "a", scene: "room-2" });
    expect(preparing(twice.state).ready).toEqual(["a"]);
    expect(twice.broadcasts).toEqual([]);
  });

  it("ignores readiness when no switch is in progress", () => {
    const idle = initialRoomState("room-1");
    const result = reduce(idle, { type: "playerReady", playerId: "a", scene: "room-2" });
    expect(result.state).toBe(idle);
  });
});

describe("reduce — playerCannotPrepare", () => {
  const base: PreparingState = {
    phase: "preparing",
    currentScene: "room-1",
    toScene: "room-2",
    expected: ["a", "b"],
    ready: ["a"],
    deadline: 1000,
  };

  it("aborts the switch early and stays on the current scene", () => {
    const result = reduce(base, { type: "playerCannotPrepare", playerId: "b", scene: "room-2" });
    expect(result.broadcasts).toEqual([
      { type: "abortSwitch", scene: "room-2", reason: "cannot_prepare" },
    ]);
    expect(result.state).toEqual({ phase: "idle", currentScene: "room-1" });
  });

  it("ignores a report for a different scene", () => {
    const result = reduce(base, { type: "playerCannotPrepare", playerId: "b", scene: "room-9" });
    expect(result.state).toBe(base);
    expect(result.broadcasts).toEqual([]);
  });

  it("ignores a report from a player not part of the switch", () => {
    const result = reduce(base, { type: "playerCannotPrepare", playerId: "z", scene: "room-2" });
    expect(result.state).toBe(base);
    expect(result.broadcasts).toEqual([]);
  });

  it("ignores a report when no switch is in progress", () => {
    const idle = initialRoomState("room-1");
    const result = reduce(idle, { type: "playerCannotPrepare", playerId: "a", scene: "room-2" });
    expect(result.state).toBe(idle);
    expect(result.broadcasts).toEqual([]);
  });
});

describe("reduce — playerLeft", () => {
  const base: PreparingState = {
    phase: "preparing",
    currentScene: "room-1",
    toScene: "room-2",
    expected: ["a", "b"],
    ready: ["a"],
    deadline: 1000,
  };

  it("commits when the departing player was the last blocker", () => {
    const result = reduce(base, { type: "playerLeft", playerId: "b" });
    expect(result.broadcasts).toEqual([{ type: "commitScene", scene: "room-2" }]);
    expect(result.state).toEqual({ phase: "idle", currentScene: "room-2" });
  });

  it("shrinks the expected set without committing when others remain", () => {
    const threeWay: PreparingState = { ...base, expected: ["a", "b", "c"], ready: ["a"] };
    const result = reduce(threeWay, { type: "playerLeft", playerId: "b" });
    expect(result.broadcasts).toEqual([]);
    const state = preparing(result.state);
    expect(state.expected).toEqual(["a", "c"]);
    expect(state.ready).toEqual(["a"]);
  });

  it("ignores departure of a player not in the switch", () => {
    const result = reduce(base, { type: "playerLeft", playerId: "z" });
    expect(result.state).toBe(base);
  });

  it("ignores departures when no switch is in progress", () => {
    const idle = initialRoomState("room-1");
    const result = reduce(idle, { type: "playerLeft", playerId: "a" });
    expect(result.state).toBe(idle);
  });
});

describe("reduce — tick", () => {
  const base: PreparingState = {
    phase: "preparing",
    currentScene: "room-1",
    toScene: "room-2",
    expected: ["a", "b"],
    ready: ["a"],
    deadline: 1000,
  };

  it("does nothing before the deadline", () => {
    const result = reduce(base, { type: "tick", now: 999 });
    expect(result.broadcasts).toEqual([]);
    expect(result.state).toBe(base);
  });

  it("aborts and stays on the current scene once the deadline passes", () => {
    const result = reduce(base, { type: "tick", now: 1000 });
    expect(result.broadcasts).toEqual([
      { type: "abortSwitch", scene: "room-2", reason: "timeout" },
    ]);
    expect(result.state).toEqual({ phase: "idle", currentScene: "room-1" });
  });

  it("ignores ticks when no switch is in progress", () => {
    const idle = initialRoomState("room-1");
    const result = reduce(idle, { type: "tick", now: 9999 });
    expect(result.state).toBe(idle);
  });
});

describe("SceneSwitchCoordinator", () => {
  it("runs a full request -> ready -> commit handshake", () => {
    const room = new SceneSwitchCoordinator("lobby");
    const prepare = room.dispatch({
      type: "requestSwitch",
      toScene: "arena",
      players: ["p1", "p2"],
      deadline: 5000,
    });
    expect(prepare).toEqual([
      { type: "prepareScene", scene: "arena", players: ["p1", "p2"] },
    ]);

    expect(room.dispatch({ type: "playerReady", playerId: "p1", scene: "arena" })).toEqual([]);
    const commit = room.dispatch({ type: "playerReady", playerId: "p2", scene: "arena" });
    expect(commit).toEqual([{ type: "commitScene", scene: "arena" }]);
    expect(room.state).toEqual({ phase: "idle", currentScene: "arena" });
  });

  it("aborts a stalled handshake on timeout and keeps the old scene", () => {
    const room = new SceneSwitchCoordinator("lobby");
    room.dispatch({
      type: "requestSwitch",
      toScene: "arena",
      players: ["p1", "p2"],
      deadline: 5000,
    });
    room.dispatch({ type: "playerReady", playerId: "p1", scene: "arena" });
    const abort = room.dispatch({ type: "tick", now: 5000 });
    expect(abort).toEqual([{ type: "abortSwitch", scene: "arena", reason: "timeout" }]);
    expect(room.state).toEqual({ phase: "idle", currentScene: "lobby" });
  });
});
