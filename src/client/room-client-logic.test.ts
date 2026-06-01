import { describe, it, expect } from "vitest";
import { RoomClientLogic } from "./room-client-logic.js";
import type { SceneCatalog } from "./room-client-logic.js";
import { FakeSceneRuntime } from "../runtime/fake-scene-runtime.js";
import { runSandbox } from "../sandbox/sandbox.js";
import type { Scene } from "../scene-schema/scene-schema.js";

/**
 * T1 unit tests for the socket-free client brain. A FakeSceneRuntime stands in
 * for the engine; every server message and local interaction has a deterministic,
 * observable outcome (host state + outbound messages).
 */

const roomOne: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [
    {
      id: "door",
      model: "door.glb",
      transform: { position: [0, 1, -2] },
      triggers: [
        { on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] },
        {
          on: "gaze",
          duration: 1.5,
          actions: [{ type: "setVisible", target: "door", visible: false }],
        },
      ],
    },
  ],
};

const roomTwo: Scene = {
  version: 1,
  sceneId: "room-2",
  entities: [{ id: "box", model: "box.glb", transform: { position: [0, 0, 0] } }],
};

const catalog: SceneCatalog = { "room-1": roomOne, "room-2": roomTwo };

function make(cat: SceneCatalog = catalog) {
  const host = new FakeSceneRuntime();
  return { host, client: new RoomClientLogic("p1", host, cat) };
}

describe("RoomClientLogic", () => {
  it("announces presence with a join message", () => {
    const { client } = make();
    expect(client.join()).toEqual({ type: "join", playerId: "p1" });
    expect(client.join([1, 2, 3])).toEqual({ type: "join", playerId: "p1", position: [1, 2, 3] });
  });

  it("builds the welcomed scene on the host", () => {
    const { host, client } = make();
    expect(client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } })).toEqual([]);
    expect(client.currentSceneId).toBe("room-1");
    expect(host.getEntity("door")).toBeDefined();
  });

  it("confirms ready for a prepare it has assets for", () => {
    const { client } = make();
    expect(client.receive({ type: "prepareScene", scene: "room-2" })).toEqual([
      { type: "ready", scene: "room-2" },
    ]);
  });

  it("reports cannotPrepare (not silence) for a prepare it lacks assets for", () => {
    const { client } = make({ "room-1": roomOne }); // no room-2
    // Early-abort signal: the room can drop the switch NOW instead of waiting out
    // the full deadline (the "<1s switch" goal can't afford a stalled timeout).
    expect(client.receive({ type: "prepareScene", scene: "room-2" })).toEqual([
      { type: "cannotPrepare", scene: "room-2" },
    ]);
    expect(client.missingScenes).toEqual(["room-2"]);
  });

  it("swaps the host world on commit", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    client.receive({ type: "commitScene", scene: "room-2" });
    expect(client.currentSceneId).toBe("room-2");
    expect(host.getEntity("box")).toBeDefined();
    expect(host.getEntity("door")).toBeUndefined();
  });

  it("does nothing on abort, switch-rejected, or error", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    expect(client.receive({ type: "abortSwitch", scene: "room-2", reason: "timeout" })).toEqual([]);
    expect(
      client.receive({ type: "abortSwitch", scene: "room-2", reason: "cannot_prepare" }),
    ).toEqual([]);
    expect(
      client.receive({ type: "switchRejected", scene: "room-2", reason: "not_deployable" }),
    ).toEqual([]);
    expect(client.receive({ type: "error", message: "nope" })).toEqual([]);
    // The room stays on the scene it had — a rejected switch never committed.
    expect(client.currentSceneId).toBe("room-1");
    expect(host.getEntity("door")).toBeDefined();
  });

  it("stays put on a room_not_started switch-rejection (waiting lobby)", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    // A multi-room reason the single-room schema never carried — must parse and no-op,
    // not be dropped as malformed. The room stays on its current scene.
    expect(
      client.receive({ type: "switchRejected", scene: "room-2", reason: "room_not_started" }),
    ).toEqual([]);
    expect(client.currentSceneId).toBe("room-1");
    expect(host.getEntity("door")).toBeDefined();
  });

  it("treats a roomFull refusal as purely informational (stays put, no reply)", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    // A multi-room cap refusal (§5.1): parse and no-op — the join simply didn't take.
    expect(client.receive({ type: "roomFull", room: "A", capacity: 8 })).toEqual([]);
    expect(client.currentSceneId).toBe("room-1");
    expect(host.getEntity("door")).toBeDefined();
  });

  it("adopts the room's lobby phase and host from a roomPhase message", () => {
    const { client } = make();
    // Nothing seen yet → undefined phase, no host.
    expect(client.roomPhase).toBeUndefined();
    expect(client.roomHost).toBeNull();
    expect(client.receive({ type: "roomPhase", phase: "waiting", host: "p1" })).toEqual([]);
    expect(client.roomPhase).toBe("waiting");
    expect(client.roomHost).toBe("p1");
    // The host pressing Start moves the room to active — adopted for the HUD.
    client.receive({ type: "roomPhase", phase: "active", host: "p1" });
    expect(client.roomPhase).toBe("active");
    // A hostless room (everyone left) is represented as a null host.
    client.receive({ type: "roomPhase", phase: "waiting", host: null });
    expect(client.roomHost).toBeNull();
  });

  it("routes a local scene-change interaction to the server, not the host", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });

    const outbound = client.interact({ type: "select", entityId: "door" });

    expect(outbound).toEqual([{ type: "requestSwitch", toScene: "room-2" }]);
    // The local world has NOT changed — only the server can commit the switch.
    expect(client.currentSceneId).toBe("room-1");
    expect(host.getEntity("door")).toBeDefined();
  });

  it("applies a presentational interaction locally with no outbound message", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });

    const outbound = client.interact({ type: "gaze", entityId: "door", heldSeconds: 2 });

    expect(outbound).toEqual([]);
    expect(host.getEntity("door")!.visible).toBe(false);
  });

  it("ignores interactions before a scene is loaded", () => {
    const { client } = make();
    expect(client.interact({ type: "select", entityId: "door" })).toEqual([]);
  });

  it("ignores welcomes for scenes not in the catalog", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "ghost" } });
    expect(client.currentSceneId).toBeUndefined();
    expect(client.missingScenes).toEqual(["ghost"]);
    expect(host.getEntity("door")).toBeUndefined();
  });

  it("ignores malformed server messages", () => {
    const { client } = make();
    expect(client.receive({ type: "nonsense" })).toEqual([]);
    expect(client.receive("not even an object")).toEqual([]);
    expect(client.receive({ type: "prepareScene" })).toEqual([]); // missing scene
  });

  it("seeds the world replica from a welcome snapshot", () => {
    const { client } = make();
    client.receive({
      type: "welcome",
      snapshot: { currentScene: "room-1", world: { score: 7, flag: true } },
    });
    expect(client.worldState).toEqual({ score: 7, flag: true });
  });

  it("applies a worldSet broadcast to the world replica with no outbound reply", () => {
    const { client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    expect(client.receive({ type: "worldSet", key: "score", value: 3 })).toEqual([]);
    expect(client.worldState).toEqual({ score: 3 });
    client.receive({ type: "worldSet", key: "score", value: 9 });
    expect(client.worldState.score).toBe(9);
  });

  it("renders a spawn broadcast into the live scene", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    expect(
      client.receive({
        type: "spawn",
        id: "treasure",
        model: "treasure.glb",
        transform: { position: [1, 2, 3] },
      }),
    ).toEqual([]);
    const treasure = host.getEntity("treasure")!;
    expect(treasure.position).toEqual([1, 2, 3]);
    expect(host.getEntity("door")).toBeDefined();
  });

  it("removes a despawn broadcast from the live scene", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    client.receive({
      type: "spawn",
      id: "treasure",
      model: "treasure.glb",
      transform: { position: [0, 0, 0] },
    });
    expect(client.receive({ type: "despawn", id: "treasure" })).toEqual([]);
    expect(host.getEntity("treasure")).toBeUndefined();
    expect(host.getEntity("door")).toBeDefined();
  });

  it("replays snapshot entities on a late-join welcome", () => {
    const { host, client } = make();
    client.receive({
      type: "welcome",
      snapshot: {
        currentScene: "room-1",
        entities: [{ id: "relic", model: "relic.glb", transform: { position: [4, 0, 0] } }],
      },
    });
    expect(host.getEntity("door")).toBeDefined();
    expect(host.getEntity("relic")!.position).toEqual([4, 0, 0]);
  });

  it("does not replay snapshot entities when the welcomed scene is missing", () => {
    const { host, client } = make();
    client.receive({
      type: "welcome",
      snapshot: {
        currentScene: "ghost",
        entities: [{ id: "relic", model: "relic.glb", transform: { position: [0, 0, 0] } }],
      },
    });
    expect(client.missingScenes).toEqual(["ghost"]);
    expect(host.getEntity("relic")).toBeUndefined();
  });

  it("runs a script's presentational commands on the host with no outbound", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    const outbound = client.dispatchScript({
      commands: [{ kind: "command", op: "setVisible", target: "door", visible: false }],
      intents: [],
    });
    expect(outbound).toEqual([]);
    expect(host.getEntity("door")!.visible).toBe(false);
  });

  it("ships a script's authoritative intents to the server, never applying them locally", () => {
    const { host, client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });

    // A whole sandbox-eval's worth of primitives, routed under one quota — the
    // real seam: untrusted calls → runSandbox → client send path.
    const result = runSandbox(
      [
        { op: "setVisible", target: "door", visible: false }, // presentational → local
        { op: "worldSet", key: "score", value: 5 }, // authoritative → intent
        { op: "spawn", id: "treasure", model: "t.glb", transform: { position: [1, 2, 3] } },
        { op: "despawn", id: "treasure" },
      ],
      { maxCalls: 10 },
    );

    const outbound = client.dispatchScript(result);

    // The presentational command ran locally on the host...
    expect(host.getEntity("door")!.visible).toBe(false);
    // ...while the host saw NO authoritative mutation (spawn/despawn go via server).
    expect(host.getEntity("treasure")).toBeUndefined();
    // The authoritative primitives are shipped as intents, in call order.
    expect(outbound).toEqual([
      { type: "intent", primitive: { op: "worldSet", key: "score", value: 5 } },
      {
        type: "intent",
        primitive: { op: "spawn", id: "treasure", model: "t.glb", transform: { position: [1, 2, 3] } },
      },
      { type: "intent", primitive: { op: "despawn", id: "treasure" } },
    ]);
  });

  it("ships a loadScene intent without switching the local scene", () => {
    const { client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    const outbound = client.dispatchScript({
      commands: [],
      intents: [{ kind: "intent", op: "loadScene", sceneId: "room-2" }],
    });
    expect(outbound).toEqual([{ type: "intent", primitive: { op: "loadScene", sceneId: "room-2" } }]);
    // Authoritative: the server runs the all-ready handshake, so we stay put.
    expect(client.currentSceneId).toBe("room-1");
  });

  it("dispatches an empty script routing as a no-op", () => {
    const { client } = make();
    client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
    expect(client.dispatchScript({ commands: [], intents: [] })).toEqual([]);
  });

  describe("player position sync (FR-X4)", () => {
    it("reports the local pose to the server with a move message", () => {
      const { client } = make();
      // Only the position rides the wire — the playerId is the socket binding.
      expect(client.move([1, 2, 3])).toEqual({ type: "move", position: [1, 2, 3] });
    });

    it("tracks a remote player's pose from a playerMoved broadcast", () => {
      const { client } = make();
      client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
      expect(client.remotePlayers.size).toBe(0);
      expect(client.receive({ type: "playerMoved", playerId: "p2", position: [4, 5, 6] })).toEqual([]);
      expect(client.remotePlayers.get("p2")).toEqual([4, 5, 6]);
      // A later move overwrites the prior pose for that player.
      client.receive({ type: "playerMoved", playerId: "p2", position: [7, 8, 9] });
      expect(client.remotePlayers.get("p2")).toEqual([7, 8, 9]);
    });

    it("ignores its own pose echo (the broadcast goes to everyone, including us)", () => {
      const { client } = make();
      client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
      // The server broadcasts our own move back to us; the local camera is the
      // source of truth for the local avatar, so we never store self in `remote`.
      client.receive({ type: "playerMoved", playerId: "p1", position: [9, 9, 9] });
      expect(client.remotePlayers.has("p1")).toBe(false);
      expect(client.remotePlayers.size).toBe(0);
    });

    it("seeds remote poses from a welcome snapshot, excluding self", () => {
      const { client } = make();
      client.receive({
        type: "welcome",
        snapshot: {
          currentScene: "room-1",
          players: [
            { id: "p1", position: [0, 0, 0] }, // self — skipped
            { id: "p2", position: [1, 0, 0] },
            { id: "p3", position: [2, 0, 0] },
          ],
        },
      });
      expect(client.remotePlayers.has("p1")).toBe(false);
      expect(client.remotePlayers.get("p2")).toEqual([1, 0, 0]);
      expect(client.remotePlayers.get("p3")).toEqual([2, 0, 0]);
      expect(client.remotePlayers.size).toBe(2);
    });

    it("re-seeds remote poses on each welcome (a reconnect snapshot is authoritative)", () => {
      const { client } = make();
      client.receive({ type: "playerMoved", playerId: "p2", position: [1, 1, 1] });
      // A fresh welcome (e.g. reconnect) replaces the remote map wholesale — stale
      // poses from before the drop must not linger.
      client.receive({
        type: "welcome",
        snapshot: { currentScene: "room-1", players: [{ id: "p3", position: [5, 5, 5] }] },
      });
      expect(client.remotePlayers.has("p2")).toBe(false);
      expect(client.remotePlayers.get("p3")).toEqual([5, 5, 5]);
    });

    it("drops a remote pose on a playerLeft broadcast (presence removal)", () => {
      const { client } = make();
      client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
      client.receive({ type: "playerMoved", playerId: "p2", position: [4, 5, 6] });
      expect(client.remotePlayers.has("p2")).toBe(true);
      // The player disconnected — the page disposes the avatar once the pose is gone.
      expect(client.receive({ type: "playerLeft", playerId: "p2" })).toEqual([]);
      expect(client.remotePlayers.has("p2")).toBe(false);
      expect(client.remotePlayers.size).toBe(0);
    });

    it("ignores a playerLeft for an unknown player (no throw, no change)", () => {
      const { client } = make();
      client.receive({ type: "welcome", snapshot: { currentScene: "room-1" } });
      client.receive({ type: "playerMoved", playerId: "p2", position: [1, 1, 1] });
      // A playerLeft we have no pose for (e.g. our own echo, or one we never saw
      // move) is a harmless no-op — the map is unchanged.
      expect(client.receive({ type: "playerLeft", playerId: "ghost" })).toEqual([]);
      expect(client.remotePlayers.get("p2")).toEqual([1, 1, 1]);
      expect(client.remotePlayers.size).toBe(1);
    });
  });
});
