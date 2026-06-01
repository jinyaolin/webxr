import { describe, it, expect } from "vitest";
import { RoomRegistry, DEFAULT_MAX_PLAYERS, type RoutedDirective } from "./room-registry.js";
import type { ScriptPrimitive } from "../script-primitives/script-primitives.js";

/**
 * T1 unit tests for the multi-room routing brain. Everything is pure and
 * deterministic — no socket, no clock (time is the injected `now`), so each
 * routing / lifecycle / lobby-phase rule is asserted headlessly (§5.2).
 */

/** Build a registry and drive one room to `active` (joined + host-started). */
function activeRoom(
  roomId = "r",
  host = "alice",
  opts?: ConstructorParameters<typeof RoomRegistry>[0],
): RoomRegistry {
  const reg = new RoomRegistry(opts);
  reg.handleJoin(roomId, host);
  reg.handleStart(roomId, host);
  return reg;
}

const worldSet = (key: string, value: number): ScriptPrimitive => ({
  op: "worldSet",
  key,
  value,
});
const loadScene = (sceneId: string): ScriptPrimitive => ({ op: "loadScene", sceneId });

const hasBroadcast = (dirs: RoutedDirective[], type: string): boolean =>
  dirs.some((d) => d.kind === "broadcast" && d.message.type === type);
const hasSendTo = (dirs: RoutedDirective[], to: string, type: string): boolean =>
  dirs.some((d) => d.kind === "send" && d.to === to && d.message.type === type);

describe("room isolation & lifecycle", () => {
  it("lazily creates a room on first join; the joiner becomes host", () => {
    const reg = new RoomRegistry({ initialScene: "lobby" });
    expect(reg.roomCount).toBe(0);

    reg.handleJoin("room-A", "alice");
    expect(reg.roomCount).toBe(1);
    expect(reg.hasRoom("room-A")).toBe(true);
    expect(reg.hostOf("room-A")).toBe("alice");
    expect(reg.phaseOf("room-A")).toBe("waiting");
    expect(reg.currentSceneOf("room-A")).toBe("lobby");
    expect(reg.membersOf("room-A")).toEqual(["alice"]);
  });

  it("keeps rooms independent — distinct logic, host and members per roomId", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("room-A", "alice");
    reg.handleJoin("room-B", "bob");

    expect(reg.roomCount).toBe(2);
    expect(reg.hostOf("room-A")).toBe("alice");
    expect(reg.hostOf("room-B")).toBe("bob");
    expect(reg.membersOf("room-A")).toEqual(["alice"]);
    expect(reg.membersOf("room-B")).toEqual(["bob"]);
  });

  it("tags every directive of a join with the room and welcomes + reports phase", () => {
    const reg = new RoomRegistry();
    const dirs = reg.handleJoin("room-A", "alice");

    expect(dirs.every((d) => d.roomId === "room-A")).toBe(true);
    expect(hasSendTo(dirs, "alice", "welcome")).toBe(true);
    // The newcomer learns the lobby phase + who the host is.
    expect(dirs).toContainEqual({
      roomId: "room-A",
      kind: "send",
      to: "alice",
      message: { type: "roomPhase", phase: "waiting", host: "alice" },
    });
  });

  it("treats a rejoin of the same player as idempotent (no duplicate membership)", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "alice");
    expect(reg.membersOf("r")).toEqual(["alice"]);
    expect(reg.roomCount).toBe(1);
    expect(reg.hostOf("r")).toBe("alice");
  });

  it("recycles a room when its last member leaves, and rebuilds it fresh", () => {
    const reg = activeRoom("r", "alice"); // active, scene 'lobby'
    reg.handleRequestSwitch("r", "lobby2", 1000); // mutate some state first is fine
    reg.handleLeave("r", "alice");

    expect(reg.hasRoom("r")).toBe(false);
    expect(reg.roomCount).toBe(0);

    // A future join on the same id is a brand-new waiting room, not a stale one.
    reg.handleJoin("r", "bob");
    expect(reg.phaseOf("r")).toBe("waiting");
    expect(reg.hostOf("r")).toBe("bob");
    expect(reg.currentSceneOf("r")).toBe("lobby");
  });

  it("returns undefined observers for an unknown room", () => {
    const reg = new RoomRegistry();
    expect(reg.phaseOf("ghost")).toBeUndefined();
    expect(reg.hostOf("ghost")).toBeUndefined();
    expect(reg.membersOf("ghost")).toBeUndefined();
    expect(reg.currentSceneOf("ghost")).toBeUndefined();
    expect(reg.hasRoom("ghost")).toBe(false);
  });

  it("no-ops every handler for an unknown room", () => {
    const reg = new RoomRegistry();
    expect(reg.handleStart("ghost", "x")).toEqual([]);
    expect(reg.handleRequestSwitch("ghost", "s", 0)).toEqual([]);
    expect(reg.handleReady("ghost", "x", "s")).toEqual([]);
    expect(reg.handleCannotPrepare("ghost", "x", "s")).toEqual([]);
    expect(reg.handleIntent("ghost", worldSet("k", 1), 0)).toEqual([]);
    expect(reg.handleMove("ghost", "x", [1, 2, 3])).toEqual([]);
    expect(reg.handleLeave("ghost", "x")).toEqual([]);
    expect(reg.handleTimeout("ghost", 0)).toEqual([]);
  });
});

describe("waiting → active lobby lifecycle", () => {
  it("refuses scene switches while waiting, keeping the room in its lobby", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    const dirs = reg.handleRequestSwitch("r", "scene-2", 1000);

    expect(dirs).toEqual([
      {
        roomId: "r",
        kind: "broadcast",
        message: { type: "switchRejected", scene: "scene-2", reason: "room_not_started" },
      },
    ]);
    expect(reg.currentSceneOf("r")).toBe("lobby");
  });

  it("lets the host start the room: waiting → active, broadcasting the phase", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    const dirs = reg.handleStart("r", "alice");

    expect(dirs).toEqual([
      { roomId: "r", kind: "broadcast", message: { type: "roomPhase", phase: "active", host: "alice" } },
    ]);
    expect(reg.phaseOf("r")).toBe("active");
  });

  it("only the host can start; a non-host start is a no-op", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "bob");
    expect(reg.handleStart("r", "bob")).toEqual([]);
    expect(reg.phaseOf("r")).toBe("waiting");
  });

  it("is idempotent: starting an already-active room is a no-op", () => {
    const reg = activeRoom("r", "alice");
    expect(reg.handleStart("r", "alice")).toEqual([]);
    expect(reg.phaseOf("r")).toBe("active");
  });

  it("rejects a waiting-phase loadScene intent, drops other waiting mutations", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");

    expect(reg.handleIntent("r", loadScene("scene-2"), 1000)).toEqual([
      {
        roomId: "r",
        kind: "broadcast",
        message: { type: "switchRejected", scene: "scene-2", reason: "room_not_started" },
      },
    ]);
    // worldSet/spawn/despawn are simply dropped in the lobby — nothing has started.
    expect(reg.handleIntent("r", worldSet("score", 5), 1000)).toEqual([]);
  });
});

describe("scene-switch handshake (active room)", () => {
  it("runs the all-ready handshake and commits, all directives tagged with the room", () => {
    const reg = activeRoom("r", "alice");
    const sw = reg.handleRequestSwitch("r", "scene-2", 1000);

    expect(sw.every((d) => d.roomId === "r")).toBe(true);
    expect(hasBroadcast(sw, "prepareScene")).toBe(true);
    expect(sw.some((d) => d.kind === "armTimeout")).toBe(true);
    expect(reg.currentSceneOf("r")).toBe("lobby"); // not committed yet

    const ready = reg.handleReady("r", "alice", "scene-2");
    expect(hasBroadcast(ready, "commitScene")).toBe(true);
    expect(reg.currentSceneOf("r")).toBe("scene-2");
  });

  it("arms the timeout at now + switchTimeoutMs and aborts on timeout", () => {
    const reg = activeRoom("r", "alice", { switchTimeoutMs: 5000 });
    reg.handleJoin("r", "bob"); // a second member so a single ready can't commit
    const sw = reg.handleRequestSwitch("r", "scene-2", 1000);
    expect(sw.find((d) => d.kind === "armTimeout")).toMatchObject({
      roomId: "r",
      kind: "armTimeout",
      deadline: 6000,
    });

    reg.handleReady("r", "alice", "scene-2"); // bob never readies
    const out = reg.handleTimeout("r", 6000);
    expect(hasBroadcast(out, "abortSwitch")).toBe(true);
    expect(reg.currentSceneOf("r")).toBe("lobby"); // everyone stays put
  });

  it("early-aborts via cannotPrepare, routed through the registry", () => {
    const reg = activeRoom("r", "alice");
    reg.handleJoin("r", "bob");
    reg.handleRequestSwitch("r", "scene-2", 1000);

    const out = reg.handleCannotPrepare("r", "bob", "scene-2");
    expect(
      out.some(
        (d) =>
          d.kind === "broadcast" &&
          d.message.type === "abortSwitch" &&
          d.message.reason === "cannot_prepare",
      ),
    ).toBe(true);
    expect(reg.currentSceneOf("r")).toBe("lobby");
  });

  it("no-ops a timeout whose room was recycled before the timer fired", () => {
    const reg = activeRoom("r", "alice");
    reg.handleRequestSwitch("r", "scene-2", 1000);
    reg.handleLeave("r", "alice"); // last member → room recycled
    expect(reg.handleTimeout("r", 11000)).toEqual([]);
  });

  it("folds a mid-handshake latecomer into the in-flight switch (targeted prepare)", () => {
    const reg = activeRoom("r", "alice");
    reg.handleJoin("r", "bob");
    reg.handleRequestSwitch("r", "scene-2", 1000); // alice, bob expected

    const join = reg.handleJoin("r", "carol");
    expect(join.every((d) => d.roomId === "r")).toBe(true);
    expect(hasSendTo(join, "carol", "welcome")).toBe(true);
    expect(hasSendTo(join, "carol", "prepareScene")).toBe(true); // folded in
  });
});

describe("intent arbitration (active room)", () => {
  it("broadcasts a worldSet mutation, tagged with the room", () => {
    const reg = activeRoom("r", "alice");
    expect(reg.handleIntent("r", worldSet("score", 5), 1000)).toEqual([
      { roomId: "r", kind: "broadcast", message: { type: "worldSet", key: "score", value: 5 } },
    ]);
  });

  it("broadcasts a spawn mutation, tagged with the room", () => {
    const reg = activeRoom("r", "alice");
    const spawn: ScriptPrimitive = {
      op: "spawn",
      id: "x",
      model: "m.glb",
      transform: { position: [1, 2, 3] },
    };
    expect(reg.handleIntent("r", spawn, 1000)).toEqual([
      {
        roomId: "r",
        kind: "broadcast",
        message: { type: "spawn", id: "x", model: "m.glb", transform: { position: [1, 2, 3] } },
      },
    ]);
  });

  it("routes a loadScene intent through the handshake, not a direct apply", () => {
    const reg = activeRoom("r", "alice");
    const out = reg.handleIntent("r", loadScene("scene-2"), 1000);
    expect(hasBroadcast(out, "prepareScene")).toBe(true);
    expect(reg.currentSceneOf("r")).toBe("lobby"); // not committed without ready
  });

  it("drops a presentational intent that slipped to the server (no broadcast)", () => {
    const reg = activeRoom("r", "alice");
    const present: ScriptPrimitive = { op: "setVisible", target: "x", visible: true };
    expect(reg.handleIntent("r", present, 1000)).toEqual([]);
  });
});

describe("player cap (§5.1, 需可設定)", () => {
  it("defaults to 8 and admits exactly that many genuinely-new joiners", () => {
    expect(DEFAULT_MAX_PLAYERS).toBe(8);
    const reg = new RoomRegistry();
    for (let i = 0; i < DEFAULT_MAX_PLAYERS; i++) reg.handleJoin("r", `p${i}`);
    expect(reg.membersOf("r")).toHaveLength(DEFAULT_MAX_PLAYERS);
  });

  it("refuses a genuinely-new joiner once full, with a typed roomFull (room untouched)", () => {
    const reg = new RoomRegistry({ maxPlayers: 2 });
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "bob"); // room now full (cap 2)

    const dirs = reg.handleJoin("r", "carol");
    expect(dirs).toEqual([
      {
        roomId: "r",
        kind: "send",
        to: "carol",
        message: { type: "roomFull", room: "r", capacity: 2 },
      },
    ]);
    // No welcome, no membership growth, host/phase unchanged.
    expect(hasSendTo(dirs, "carol", "welcome")).toBe(false);
    expect(reg.membersOf("r")).toEqual(["alice", "bob"]);
    expect(reg.hostOf("r")).toBe("alice");
    expect(reg.phaseOf("r")).toBe("waiting");
  });

  it("always re-admits a reconnecting member, even at capacity", () => {
    const reg = new RoomRegistry({ maxPlayers: 2 });
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "bob"); // full

    // alice reconnects (already a member) — re-admitted, gets a fresh welcome.
    const dirs = reg.handleJoin("r", "alice");
    expect(hasSendTo(dirs, "alice", "welcome")).toBe(true);
    expect(reg.membersOf("r")).toEqual(["alice", "bob"]);
  });

  it("a brand-new room can never be full (degenerate maxPlayers: 0 still admits the first)", () => {
    const reg = new RoomRegistry({ maxPlayers: 0 });
    const dirs = reg.handleJoin("r", "alice");
    expect(hasSendTo(dirs, "alice", "welcome")).toBe(true);
    expect(reg.membersOf("r")).toEqual(["alice"]);
    // But the (now-existing) room is over its 0 cap, so a second joiner is refused.
    expect(hasSendTo(reg.handleJoin("r", "bob"), "bob", "roomFull")).toBe(true);
    expect(reg.membersOf("r")).toEqual(["alice"]);
  });

  it("frees a slot when a member leaves, re-admitting a new joiner", () => {
    const reg = new RoomRegistry({ maxPlayers: 2 });
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "bob"); // full
    expect(hasSendTo(reg.handleJoin("r", "carol"), "carol", "roomFull")).toBe(true);

    reg.handleLeave("r", "bob"); // a slot opens
    const dirs = reg.handleJoin("r", "carol");
    expect(hasSendTo(dirs, "carol", "welcome")).toBe(true);
    expect(reg.membersOf("r")).toEqual(["alice", "carol"]);
  });

  it("caps each room independently — one full room doesn't block another", () => {
    const reg = new RoomRegistry({ maxPlayers: 1 });
    reg.handleJoin("A", "alice"); // A full
    expect(hasSendTo(reg.handleJoin("A", "bob"), "bob", "roomFull")).toBe(true);

    // A different room is unaffected.
    const dirs = reg.handleJoin("B", "bob");
    expect(hasSendTo(dirs, "bob", "welcome")).toBe(true);
    expect(reg.membersOf("B")).toEqual(["bob"]);
  });
});

describe("host reassignment & cross-room isolation", () => {
  it("reassigns the host to another member when the host leaves", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "bob");

    const dirs = reg.handleLeave("r", "alice"); // host leaves
    expect(reg.hostOf("r")).toBe("bob");
    expect(reg.hasRoom("r")).toBe(true);
    expect(
      dirs.some(
        (d) => d.kind === "broadcast" && d.message.type === "roomPhase" && d.message.host === "bob",
      ),
    ).toBe(true);
  });

  it("does not reassign or announce when a non-host leaves", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    reg.handleJoin("r", "bob");

    const dirs = reg.handleLeave("r", "bob"); // non-host leaves
    expect(reg.hostOf("r")).toBe("alice");
    expect(reg.membersOf("r")).toEqual(["alice"]);
    expect(hasBroadcast(dirs, "roomPhase")).toBe(false);
  });

  it("keeps two active rooms' traffic isolated by roomId", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("A", "a");
    reg.handleStart("A", "a");
    reg.handleJoin("B", "b");
    reg.handleStart("B", "b");

    const swA = reg.handleRequestSwitch("A", "s2", 1000);
    expect(swA.every((d) => d.roomId === "A")).toBe(true);

    const wsB = reg.handleIntent("B", worldSet("k", 1), 1000);
    expect(wsB.every((d) => d.roomId === "B")).toBe(true);

    // A's in-flight switch never touches B's scene.
    expect(reg.currentSceneOf("B")).toBe("lobby");
  });
});

describe("player position sync (FR-X4)", () => {
  it("broadcasts a joined player's move to that room only, tagged with the roomId", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");

    const dirs = reg.handleMove("r", "alice", [1, 2, 3]);
    expect(dirs).toEqual([
      {
        roomId: "r",
        kind: "broadcast",
        message: { type: "playerMoved", playerId: "alice", position: [1, 2, 3] },
      },
    ]);
  });

  it("syncs position in the waiting lobby, not just an active room", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice"); // still waiting — host hasn't started
    expect(reg.phaseOf("r")).toBe("waiting");

    // Position is presence-level: players see each other move in the lobby, unlike
    // a scene switch which the lobby refuses.
    expect(hasBroadcast(reg.handleMove("r", "alice", [4, 5, 6]), "playerMoved")).toBe(true);
  });

  it("no-ops a move for a player who never joined (no phantom ghost)", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("r", "alice");
    // The update-only mutator never creates an absent player.
    expect(reg.handleMove("r", "stranger", [1, 1, 1])).toEqual([]);
  });

  it("keeps two rooms' position traffic isolated by roomId", () => {
    const reg = new RoomRegistry();
    reg.handleJoin("A", "a");
    reg.handleJoin("B", "b");

    const moveA = reg.handleMove("A", "a", [9, 0, 0]);
    expect(moveA.every((d) => d.roomId === "A")).toBe(true);
    // A move in A carries no traffic tagged for B.
    expect(moveA.some((d) => d.roomId === "B")).toBe(false);
  });
});
