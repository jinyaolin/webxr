import { describe, it, expect } from "vitest";
import { RoomServerLogic, ClientMessageSchema } from "./room-server-logic.js";

/**
 * T1 unit tests for the socket-free room brain. Time is injected as `now`, so
 * every handshake outcome — prepare, commit, abort, late-join — is deterministic.
 */
describe("RoomServerLogic", () => {
  const make = (scene = "room-1", timeoutMs?: number) =>
    new RoomServerLogic("room", scene, timeoutMs);

  it("welcomes a joining player with a snapshot of the current scene", () => {
    const logic = make("lobby");
    const directives = logic.handleJoin("p1", [1, 2, 3]);

    expect(directives).toEqual([
      {
        kind: "send",
        to: "p1",
        message: {
          type: "welcome",
          snapshot: {
            roomId: "room",
            currentScene: "lobby",
            world: {},
            entities: [],
            players: [{ id: "p1", position: [1, 2, 3] }],
            revision: 1,
          },
        },
      },
    ]);
  });

  it("defaults a joining player without a position to the origin", () => {
    const logic = make();
    const directives = logic.handleJoin("p1");
    const welcome = directives[0];
    expect(welcome).toMatchObject({
      kind: "send",
      message: { snapshot: { players: [{ id: "p1", position: [0, 0, 0] }] } },
    });
  });

  it("broadcasts prepareScene and arms a timeout when a switch is requested", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");

    const directives = logic.handleRequestSwitch("room-2", 1000);

    expect(directives).toEqual([
      { kind: "broadcast", message: { type: "prepareScene", scene: "room-2" } },
      { kind: "armTimeout", deadline: 11_000 },
    ]);
    // The world has NOT switched yet — it's only authoritative after commit.
    expect(logic.currentScene).toBe("room-1");
  });

  it("commits and advances the authoritative scene once everyone is ready", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0);

    expect(logic.handleReady("p1", "room-2")).toEqual([]);
    expect(logic.handleReady("p2", "room-2")).toEqual([
      { kind: "broadcast", message: { type: "commitScene", scene: "room-2" } },
    ]);
    expect(logic.currentScene).toBe("room-2");
  });

  it("commits immediately with no one to wait on (empty room)", () => {
    const logic = make("room-1");
    const directives = logic.handleRequestSwitch("room-2", 0);

    expect(directives).toEqual([
      { kind: "broadcast", message: { type: "commitScene", scene: "room-2" } },
    ]);
    expect(logic.currentScene).toBe("room-2");
  });

  it("ignores a switch request to the scene the room is already on", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    expect(logic.handleRequestSwitch("room-1", 0)).toEqual([]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("ignores readiness from a player that was never asked to switch", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleRequestSwitch("room-2", 0);
    expect(logic.handleReady("ghost", "room-2")).toEqual([]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("aborts the switch on timeout and stays on the current scene", () => {
    const logic = make("room-1", 5_000);
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0); // deadline = 5000

    // Only one player got ready; the deadline passes.
    logic.handleReady("p1", "room-2");
    const directives = logic.handleTimeout(5_000);

    expect(directives).toEqual([
      { kind: "broadcast", message: { type: "abortSwitch", scene: "room-2", reason: "timeout" } },
    ]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("lets a departing straggler unblock the switch for everyone else", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0);
    logic.handleReady("p1", "room-2");

    // p2 never got ready, then drops — the switch should now commit.
    const directives = logic.handleLeave("p2");

    expect(directives).toEqual([
      { kind: "broadcast", message: { type: "commitScene", scene: "room-2" } },
    ]);
    expect(logic.currentScene).toBe("room-2");
  });

  it("folds a mid-handshake joiner into the switch and tells them to prepare", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0); // preparing, expects p1 + p2
    logic.handleReady("p1", "room-2");

    const directives = logic.handleJoin("late");
    expect(directives).toEqual([
      {
        kind: "send",
        to: "late",
        message: { type: "welcome", snapshot: expect.objectContaining({ currentScene: "room-1" }) },
      },
      { kind: "send", to: "late", message: { type: "prepareScene", scene: "room-2" } },
    ]);
  });

  it("waits for a mid-handshake joiner before committing the switch", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0);
    logic.handleReady("p1", "room-2");
    logic.handleJoin("late"); // now expected too

    // p2 ready would have committed without the latecomer — but now it must wait.
    expect(logic.handleReady("p2", "room-2")).toEqual([]);
    expect(logic.currentScene).toBe("room-1");

    // Only once the latecomer is ready does the whole room commit together.
    expect(logic.handleReady("late", "room-2")).toEqual([
      { kind: "broadcast", message: { type: "commitScene", scene: "room-2" } },
    ]);
    expect(logic.currentScene).toBe("room-2");
  });

  it("does not prepare a normal joiner when no switch is in flight", () => {
    const logic = make("room-1");
    const directives = logic.handleJoin("p1");
    expect(directives).toEqual([
      {
        kind: "send",
        to: "p1",
        message: { type: "welcome", snapshot: expect.objectContaining({ currentScene: "room-1" }) },
      },
    ]);
  });

  it("serves a late joiner the post-switch scene (no event replay)", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleRequestSwitch("room-2", 0);
    logic.handleReady("p1", "room-2"); // commits to room-2

    const directives = logic.handleJoin("late");
    expect(directives[0]).toMatchObject({
      kind: "send",
      to: "late",
      message: { type: "welcome", snapshot: { currentScene: "room-2" } },
    });
  });

  it("validates inbound messages and rejects unknown shapes at the boundary", () => {
    expect(ClientMessageSchema.safeParse({ type: "join", playerId: "p1" }).success).toBe(true);
    expect(ClientMessageSchema.safeParse({ type: "ready", scene: "room-2" }).success).toBe(true);
    expect(ClientMessageSchema.safeParse({ type: "requestSwitch", toScene: "x" }).success).toBe(true);
    expect(
      ClientMessageSchema.safeParse({
        type: "intent",
        primitive: { op: "worldSet", key: "score", value: 1 },
      }).success,
    ).toBe(true);

    expect(ClientMessageSchema.safeParse({ type: "join", playerId: "" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "bogus" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "ready" }).success).toBe(false);
    // An intent must carry a whitelisted primitive — junk ops are rejected here,
    // so an untrusted client cannot widen the Layer 2 vocabulary.
    expect(
      ClientMessageSchema.safeParse({ type: "intent", primitive: { op: "evalJs" } }).success,
    ).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "intent" }).success).toBe(false);
  });
});

describe("RoomServerLogic.handleIntent — §3.2.1 authoritative arbitration", () => {
  const make = (scene = "room-1", timeoutMs?: number) =>
    new RoomServerLogic("room", scene, timeoutMs);

  it("applies a worldSet to the session and broadcasts the change", () => {
    const logic = make();
    expect(logic.handleIntent({ op: "worldSet", key: "score", value: 7 }, 0)).toEqual([
      { kind: "broadcast", message: { type: "worldSet", key: "score", value: 7 } },
    ]);
    // A later joiner sees the world value in their snapshot.
    const welcome = logic.handleJoin("late")[0];
    expect(welcome).toMatchObject({ message: { snapshot: { world: { score: 7 } } } });
  });

  it("does not broadcast a worldSet that sets the same value (no-op)", () => {
    const logic = make();
    logic.handleIntent({ op: "worldSet", key: "score", value: 7 }, 0);
    expect(logic.handleIntent({ op: "worldSet", key: "score", value: 7 }, 0)).toEqual([]);
  });

  it("spawns an entity, broadcasts it, and reflects it in the snapshot", () => {
    const logic = make();
    const spawn = {
      op: "spawn" as const,
      id: "treasure",
      model: "treasure.glb",
      transform: { position: [1, 0, 2] as [number, number, number] },
    };
    expect(logic.handleIntent(spawn, 0)).toEqual([
      {
        kind: "broadcast",
        message: {
          type: "spawn",
          id: "treasure",
          model: "treasure.glb",
          transform: { position: [1, 0, 2] },
        },
      },
    ]);
    const welcome = logic.handleJoin("late")[0];
    expect(welcome).toMatchObject({
      message: {
        snapshot: {
          entities: [{ id: "treasure", model: "treasure.glb", transform: { position: [1, 0, 2] } }],
        },
      },
    });
  });

  it("despawns a spawned entity and broadcasts the removal", () => {
    const logic = make();
    logic.handleIntent(
      { op: "spawn", id: "treasure", model: "treasure.glb", transform: { position: [0, 0, 0] } },
      0,
    );
    expect(logic.handleIntent({ op: "despawn", id: "treasure" }, 0)).toEqual([
      { kind: "broadcast", message: { type: "despawn", id: "treasure" } },
    ]);
    const welcome = logic.handleJoin("late")[0];
    expect(welcome).toMatchObject({ message: { snapshot: { entities: [] } } });
  });

  it("does not broadcast a despawn of an entity that was never spawned (no-op)", () => {
    const logic = make();
    expect(logic.handleIntent({ op: "despawn", id: "ghost" }, 0)).toEqual([]);
  });

  it("routes a loadScene intent through the all-ready handshake, not a direct apply", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");

    const directives = logic.handleIntent({ op: "loadScene", sceneId: "room-2" }, 1000);
    expect(directives).toEqual([
      { kind: "broadcast", message: { type: "prepareScene", scene: "room-2" } },
      { kind: "armTimeout", deadline: 11_000 },
    ]);
    // Not applied yet — only authoritative after the handshake commits.
    expect(logic.currentScene).toBe("room-1");
  });

  it("ignores presentational primitives that should never arrive as intents", () => {
    const logic = make();
    expect(logic.handleIntent({ op: "playAnim", target: "relic", clip: "spin", loop: true }, 0)).toEqual([]);
    expect(logic.handleIntent({ op: "playSound", sound: "chime", volume: 1 }, 0)).toEqual([]);
    expect(logic.handleIntent({ op: "setVisible", target: "rune", visible: true }, 0)).toEqual([]);
  });
});
