import { describe, it, expect } from "vitest";
import { RoomServerLogic, ClientMessageSchema } from "./room-server-logic.js";
import type { SceneGate } from "./room-server-logic.js";
import type { Scene } from "../scene-schema/scene-schema.js";
import { emptyStore, createScene } from "../scene-repository/scene-repository.js";
import {
  initialReviewRecord,
  reduce as reduceReview,
} from "../review/review-workflow.js";
import { PublishRegistry, type ReviewMap } from "../scene-publishing/publish-registry.js";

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

  it("does not arm a second timeout for a duplicate request mid-handshake", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 1000); // starts the handshake, arms one timer

    // A duplicate request for the same in-flight switch: the coordinator NO_CHANGEs
    // it (no prepareScene re-broadcast), so it must not arm a redundant, later
    // timer. Exactly one timer stays live per in-flight switch.
    expect(logic.handleRequestSwitch("room-2", 2000)).toEqual([]);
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

  it("aborts the switch early when a player reports it cannot prepare", () => {
    const logic = make("room-1", 5_000);
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0); // deadline = 5000
    logic.handleReady("p1", "room-2");

    // p2 is missing the scene's assets — abort NOW, don't wait out the deadline.
    const directives = logic.handleCannotPrepare("p2", "room-2");
    expect(directives).toEqual([
      {
        kind: "broadcast",
        message: { type: "abortSwitch", scene: "room-2", reason: "cannot_prepare" },
      },
    ]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("ignores a cannotPrepare for a player or scene not in the in-flight switch", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleRequestSwitch("room-2", 0);
    expect(logic.handleCannotPrepare("ghost", "room-2")).toEqual([]);
    expect(logic.handleCannotPrepare("p1", "room-9")).toEqual([]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("lets a departing straggler unblock the switch for everyone else", () => {
    const logic = make("room-1");
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    logic.handleRequestSwitch("room-2", 0);
    logic.handleReady("p1", "room-2");

    // p2 never got ready, then drops — the switch should now commit. The
    // presence-removal (playerLeft) is broadcast first (cause), then the
    // now-unblocked commit (effect).
    const directives = logic.handleLeave("p2");

    expect(directives).toEqual([
      { kind: "broadcast", message: { type: "playerLeft", playerId: "p2" } },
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
    expect(ClientMessageSchema.safeParse({ type: "cannotPrepare", scene: "room-2" }).success).toBe(true);
    expect(ClientMessageSchema.safeParse({ type: "requestSwitch", toScene: "x" }).success).toBe(true);
    // A move carries ONLY a finite Vec3 position — the playerId comes from the
    // socket binding, never the wire.
    expect(ClientMessageSchema.safeParse({ type: "move", position: [1, 2, 3] }).success).toBe(true);
    expect(ClientMessageSchema.safeParse({ type: "move" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "move", position: [1, 2] }).success).toBe(false);
    expect(
      ClientMessageSchema.safeParse({ type: "move", position: [1, 2, Infinity] }).success,
    ).toBe(false);
    // A move must not smuggle in a playerId — discriminatedUnion ignores extras,
    // but the position is the only payload the brain reads.
    expect(ClientMessageSchema.safeParse({ type: "move", position: [0, 0, 0] }).success).toBe(true);
    expect(
      ClientMessageSchema.safeParse({
        type: "intent",
        primitive: { op: "worldSet", key: "score", value: 1 },
      }).success,
    ).toBe(true);

    expect(ClientMessageSchema.safeParse({ type: "join", playerId: "" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "bogus" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "ready" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "cannotPrepare" }).success).toBe(false);
    // An intent must carry a whitelisted primitive — junk ops are rejected here,
    // so an untrusted client cannot widen the Layer 2 vocabulary.
    expect(
      ClientMessageSchema.safeParse({ type: "intent", primitive: { op: "evalJs" } }).success,
    ).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "intent" }).success).toBe(false);
  });
});

describe("RoomServerLogic.handleMove — FR-X4 player position sync", () => {
  const make = (scene = "room-1") => new RoomServerLogic("room", scene);

  it("applies a move and broadcasts playerMoved to the room", () => {
    const logic = make();
    logic.handleJoin("p1", [0, 0, 0]);
    expect(logic.handleMove("p1", [3, 1, -2])).toEqual([
      { kind: "broadcast", message: { type: "playerMoved", playerId: "p1", position: [3, 1, -2] } },
    ]);
  });

  it("reflects the latest pose in a late-joiner's welcome snapshot", () => {
    const logic = make();
    logic.handleJoin("p1", [0, 0, 0]);
    logic.handleMove("p1", [5, 0, 7]);
    const welcome = logic.handleJoin("late")[0];
    expect(welcome).toMatchObject({
      message: { snapshot: { players: expect.arrayContaining([{ id: "p1", position: [5, 0, 7] }]) } },
    });
  });

  it("is a no-op for a player that never joined (no phantom ghost broadcast)", () => {
    const logic = make();
    expect(logic.handleMove("ghost", [1, 1, 1])).toEqual([]);
    // The ghost must not appear in a later snapshot.
    const welcome = logic.handleJoin("p1")[0];
    expect(welcome).toMatchObject({ message: { snapshot: { players: [{ id: "p1", position: [0, 0, 0] }] } } });
  });

  it("does not broadcast a move that doesn't change the position (no-op)", () => {
    const logic = make();
    logic.handleJoin("p1", [2, 3, 4]);
    expect(logic.handleMove("p1", [2, 3, 4])).toEqual([]);
  });

  it("stops broadcasting a player's moves once they leave", () => {
    const logic = make();
    logic.handleJoin("p1", [0, 0, 0]);
    logic.handleLeave("p1");
    expect(logic.handleMove("p1", [9, 9, 9])).toEqual([]);
  });
});

describe("RoomServerLogic.handleLeave — FR-X4 presence removal", () => {
  const make = (scene = "room-1") => new RoomServerLogic("room", scene);

  it("broadcasts playerLeft when a present player disconnects", () => {
    const logic = make();
    logic.handleJoin("p1");
    logic.handleJoin("p2");
    // No in-flight switch, so the only consequence is the presence-removal broadcast.
    expect(logic.handleLeave("p2")).toEqual([
      { kind: "broadcast", message: { type: "playerLeft", playerId: "p2" } },
    ]);
    // p2 is gone from a later snapshot; p1 remains.
    const welcome = logic.handleJoin("late")[0];
    expect(welcome).toMatchObject({
      message: { snapshot: { players: expect.arrayContaining([{ id: "p1", position: [0, 0, 0] }]) } },
    });
  });

  it("emits no playerLeft for a player that was never present (stale-close no-op)", () => {
    const logic = make();
    logic.handleJoin("p1");
    // A stale socket's late close for someone who isn't in the session (e.g. a
    // reconnected player whose old socket FINs) must not conjure a phantom leave
    // that would evict the live player's avatar from everyone's view.
    expect(logic.handleLeave("ghost")).toEqual([]);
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

describe("RoomServerLogic — deploy gate (核可後始可下發)", () => {
  /** A gate that only blesses the listed scene ids. */
  const allowOnly = (...scenes: string[]): SceneGate => ({
    canDeploy: (sceneId) => scenes.includes(sceneId),
  });

  it("rejects a switch to a scene the gate forbids, staying on the current one", () => {
    const logic = new RoomServerLogic("room", "room-1", undefined, allowOnly("room-1"));
    logic.handleJoin("p1");
    logic.handleJoin("p2");

    const directives = logic.handleRequestSwitch("room-2", 1000);

    // No handshake: just a rejection broadcast, no prepare, no armTimeout.
    expect(directives).toEqual([
      {
        kind: "broadcast",
        message: { type: "switchRejected", scene: "room-2", reason: "not_deployable" },
      },
    ]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("gates a loadScene intent the same way (the §3.2.1 authoritative path)", () => {
    const logic = new RoomServerLogic("room", "room-1", undefined, allowOnly("room-1"));
    logic.handleJoin("p1");

    const directives = logic.handleIntent({ op: "loadScene", sceneId: "room-2" }, 0);

    expect(directives).toEqual([
      {
        kind: "broadcast",
        message: { type: "switchRejected", scene: "room-2", reason: "not_deployable" },
      },
    ]);
    expect(logic.currentScene).toBe("room-1");
  });

  it("lets an approved target through the gate to a normal handshake", () => {
    const logic = new RoomServerLogic("room", "room-1", undefined, allowOnly("room-1", "room-2"));
    logic.handleJoin("p1");
    logic.handleJoin("p2");

    expect(logic.handleRequestSwitch("room-2", 1000)).toEqual([
      { kind: "broadcast", message: { type: "prepareScene", scene: "room-2" } },
      { kind: "armTimeout", deadline: 11_000 },
    ]);
  });

  it("allows every scene when no gate is injected (Phase 0 default)", () => {
    const logic = new RoomServerLogic("room", "room-1");
    logic.handleJoin("p1");
    // Un-reviewed "room-2" still switches — the default gate is permissive.
    expect(logic.handleRequestSwitch("room-2", 0)).toEqual([
      { kind: "broadcast", message: { type: "prepareScene", scene: "room-2" } },
      { kind: "armTimeout", deadline: 10_000 },
    ]);
  });

  it("wires a real PublishRegistry as the gate: approved deploys, un-reviewed is refused", () => {
    // A repository with two projects; only "room-2" gets approved for deploy.
    const door: Scene["entities"][number] = {
      id: "door",
      model: "door.glb",
      transform: { position: [0, 0, 0] },
    };
    const sceneOf = (id: string): Scene => ({ version: 1, sceneId: id, entities: [door] });

    let store = emptyStore();
    for (const id of ["room-1", "room-2", "room-3"]) {
      const created = createScene(store, id, sceneOf(id));
      if (!created.ok) throw new Error("fixture create failed");
      store = created.store;
    }

    // Approve room-1 (start scene) and room-2; leave room-3 an un-submitted draft.
    const approve = (id: string) => {
      let r = initialReviewRecord(id);
      r = reduceReview(r, { type: "submit", validated: true });
      r = reduceReview(r, { type: "approve", reviewer: "rev" });
      return r;
    };
    const reviews: ReviewMap = {
      "room-1": approve("room-1"),
      "room-2": approve("room-2"),
      "room-3": initialReviewRecord("room-3"),
    };

    const registry = new PublishRegistry(store, reviews);
    const logic = new RoomServerLogic("room", "room-1", undefined, registry);
    logic.handleJoin("p1");

    // Approved → handshake proceeds.
    expect(logic.handleRequestSwitch("room-2", 0)).toContainEqual({
      kind: "broadcast",
      message: { type: "prepareScene", scene: "room-2" },
    });

    // Un-reviewed draft → refused; the room never leaves its current scene.
    const logic3 = new RoomServerLogic("room", "room-1", undefined, registry);
    logic3.handleJoin("p1");
    expect(logic3.handleRequestSwitch("room-3", 0)).toEqual([
      {
        kind: "broadcast",
        message: { type: "switchRejected", scene: "room-3", reason: "not_deployable" },
      },
    ]);
    expect(logic3.currentScene).toBe("room-1");
  });

  it("consults the gate by runtime sceneId, not project id (PublishRegistry wiring)", () => {
    // The deploy gate must key on the sceneId the room switches by — not the
    // authoring project id. Here a project ("proj-2") holds a scene whose runtime
    // sceneId ("level-2") differs from its project id, so the two namespaces can't
    // coincidentally line up and mask a mis-keyed gate.
    const door: Scene["entities"][number] = {
      id: "door",
      model: "door.glb",
      transform: { position: [0, 0, 0] },
    };
    let store = emptyStore();
    const fixtures: Array<[string, string]> = [
      ["proj-1", "level-1"],
      ["proj-2", "level-2"],
    ];
    for (const [projectId, sceneId] of fixtures) {
      const created = createScene(store, projectId, { version: 1, sceneId, entities: [door] });
      if (!created.ok) throw new Error("fixture create failed");
      store = created.store;
    }
    const approve = (id: string) => {
      let r = initialReviewRecord(id);
      r = reduceReview(r, { type: "submit", validated: true });
      r = reduceReview(r, { type: "approve", reviewer: "rev" });
      return r;
    };
    const registry = new PublishRegistry(store, {
      "proj-1": approve("proj-1"),
      "proj-2": approve("proj-2"),
    });

    // Switching by the runtime sceneId is approved → the handshake proceeds.
    const logic = new RoomServerLogic("room", "level-1", undefined, registry);
    logic.handleJoin("p1");
    expect(logic.handleRequestSwitch("level-2", 0)).toContainEqual({
      kind: "broadcast",
      message: { type: "prepareScene", scene: "level-2" },
    });

    // Switching by the *project id* must be refused — it isn't a runtime target.
    const logic2 = new RoomServerLogic("room", "level-1", undefined, registry);
    logic2.handleJoin("p1");
    expect(logic2.handleRequestSwitch("proj-2", 0)).toEqual([
      {
        kind: "broadcast",
        message: { type: "switchRejected", scene: "proj-2", reason: "not_deployable" },
      },
    ]);
    expect(logic2.currentScene).toBe("level-1");
  });
});
