import { describe, it, expect } from "vitest";
import {
  initialRoomSession,
  addPlayer,
  removePlayer,
  movePlayer,
  switchScene,
  setWorld,
  spawnEntity,
  despawnEntity,
  snapshot,
  reconcile,
  needsResync,
  type RoomSession,
  type SpawnedEntity,
} from "./room-session.js";
import type { Vec3 } from "../scene-schema/scene-schema.js";

// Alias locally for terse position fixtures.
type V = Vec3;
const at = (x: number, y: number, z: number): V => [x, y, z];

const ent = (id: string, overrides: Partial<SpawnedEntity> = {}): SpawnedEntity => ({
  id,
  model: `${id}.glb`,
  transform: { position: [0, 0, 0] },
  ...overrides,
});

describe("initialRoomSession", () => {
  it("starts empty on the given scene at revision 0", () => {
    expect(initialRoomSession("room1", "lobby")).toEqual({
      roomId: "room1",
      currentScene: "lobby",
      world: {},
      entities: {},
      players: {},
      revision: 0,
    });
  });
});

describe("addPlayer", () => {
  it("adds a player and bumps the revision", () => {
    const r = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(1, 0, 0),
    });
    expect(r.players.p1).toEqual({ id: "p1", position: [1, 0, 0] });
    expect(r.revision).toBe(1);
  });

  it("updates an existing player's presence", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(0, 0, 0),
    });
    const r2 = addPlayer(r1, { id: "p1", position: at(5, 0, 0) });
    expect(r2.players.p1).toEqual({ id: "p1", position: [5, 0, 0] });
    expect(r2.revision).toBe(2);
  });

  it("is a no-op (same ref) when presence is unchanged", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(2, 3, 4),
    });
    const r2 = addPlayer(r1, { id: "p1", position: at(2, 3, 4) });
    expect(r2).toBe(r1);
    expect(r2.revision).toBe(1);
  });
});

describe("removePlayer", () => {
  it("removes a present player and bumps the revision", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(0, 0, 0),
    });
    const r2 = removePlayer(r1, "p1");
    expect(r2.players.p1).toBeUndefined();
    expect(r2.revision).toBe(2);
  });

  it("is a no-op (same ref) when the player is absent", () => {
    const r1 = initialRoomSession("r", "lobby");
    expect(removePlayer(r1, "ghost")).toBe(r1);
  });
});

describe("movePlayer — FR-X4 position sync", () => {
  it("moves an existing player and bumps the revision", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(0, 0, 0),
    });
    const r2 = movePlayer(r1, "p1", at(3, 1, -2));
    expect(r2.players.p1).toEqual({ id: "p1", position: [3, 1, -2] });
    expect(r2.revision).toBe(2);
  });

  it("never creates an absent player (no-op same ref, no phantom ghost)", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(0, 0, 0),
    });
    const r2 = movePlayer(r1, "ghost", at(9, 9, 9));
    expect(r2).toBe(r1);
    expect(r2.players.ghost).toBeUndefined();
  });

  it("is a no-op (same ref) when the position is unchanged", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(2, 3, 4),
    });
    const r2 = movePlayer(r1, "p1", at(2, 3, 4));
    expect(r2).toBe(r1);
    expect(r2.revision).toBe(1);
  });

  it("deep-copies the incoming position (snapshot never aliases the caller's array)", () => {
    const r1 = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(0, 0, 0),
    });
    const pos: V = [1, 2, 3];
    const r2 = movePlayer(r1, "p1", pos);
    pos[0] = -99; // mutate the caller's array after the move
    expect(r2.players.p1!.position).toEqual([1, 2, 3]);
  });

  it("leaves other players untouched", () => {
    let r = addPlayer(initialRoomSession("r", "lobby"), { id: "p1", position: at(0, 0, 0) });
    r = addPlayer(r, { id: "p2", position: at(5, 0, 0) });
    const moved = movePlayer(r, "p1", at(1, 1, 1));
    expect(moved.players.p2).toEqual({ id: "p2", position: [5, 0, 0] });
  });
});

describe("switchScene", () => {
  it("changes the authoritative scene and bumps the revision", () => {
    const r = switchScene(initialRoomSession("r", "lobby"), "hall");
    expect(r.currentScene).toBe("hall");
    expect(r.revision).toBe(1);
  });

  it("is a no-op (same ref) when already on that scene", () => {
    const r1 = initialRoomSession("r", "lobby");
    expect(switchScene(r1, "lobby")).toBe(r1);
  });

  it("clears runtime-spawned entities on a real switch (fresh scene)", () => {
    let r = initialRoomSession("r", "lobby");
    r = spawnEntity(r, ent("treasure"));
    expect(r.entities.treasure).toBeDefined();
    r = switchScene(r, "hall");
    expect(r.entities).toEqual({});
  });
});

describe("setWorld", () => {
  it("sets a new world value and bumps the revision", () => {
    const r = setWorld(initialRoomSession("r", "lobby"), "score", 10);
    expect(r.world.score).toBe(10);
    expect(r.revision).toBe(1);
  });

  it("overwrites an existing value", () => {
    const r1 = setWorld(initialRoomSession("r", "lobby"), "score", 10);
    const r2 = setWorld(r1, "score", 20);
    expect(r2.world.score).toBe(20);
    expect(r2.revision).toBe(2);
  });

  it("is a no-op (same ref) when the value is unchanged", () => {
    const r1 = setWorld(initialRoomSession("r", "lobby"), "flag", true);
    expect(setWorld(r1, "flag", true)).toBe(r1);
  });

  it("treats setting falsy values as a real change, not a no-op", () => {
    const r1 = setWorld(initialRoomSession("r", "lobby"), "score", 5);
    const r2 = setWorld(r1, "score", 0);
    expect(r2.world.score).toBe(0);
    expect(r2.revision).toBe(2);
  });
});

describe("spawnEntity", () => {
  it("spawns a runtime entity and bumps the revision", () => {
    const r = spawnEntity(initialRoomSession("r", "lobby"), ent("treasure"));
    expect(r.entities.treasure).toEqual({
      id: "treasure",
      model: "treasure.glb",
      transform: { position: [0, 0, 0] },
    });
    expect(r.revision).toBe(1);
  });

  it("replaces an existing entity when its transform changes", () => {
    const r1 = spawnEntity(initialRoomSession("r", "lobby"), ent("relic"));
    const r2 = spawnEntity(r1, ent("relic", { transform: { position: [1, 2, 3] } }));
    expect(r2.entities.relic?.transform.position).toEqual([1, 2, 3]);
    expect(r2.revision).toBe(2);
  });

  it("is a no-op (same ref) when the entity is unchanged", () => {
    const r1 = spawnEntity(initialRoomSession("r", "lobby"), ent("relic", {
      transform: { position: [1, 2, 3], rotation: [0, 1, 0], scale: [2, 2, 2] },
    }));
    const r2 = spawnEntity(r1, ent("relic", {
      transform: { position: [1, 2, 3], rotation: [0, 1, 0], scale: [2, 2, 2] },
    }));
    expect(r2).toBe(r1);
    expect(r2.revision).toBe(1);
  });

  it("treats an added optional transform field as a real change", () => {
    const r1 = spawnEntity(initialRoomSession("r", "lobby"), ent("relic", {
      transform: { position: [0, 0, 0] },
    }));
    const r2 = spawnEntity(r1, ent("relic", {
      transform: { position: [0, 0, 0], scale: [2, 2, 2] },
    }));
    expect(r2).not.toBe(r1);
    expect(r2.revision).toBe(2);
  });

  it("treats a changed model as a real change", () => {
    const r1 = spawnEntity(initialRoomSession("r", "lobby"), ent("relic"));
    const r2 = spawnEntity(r1, ent("relic", { model: "relic-v2.glb" }));
    expect(r2.entities.relic?.model).toBe("relic-v2.glb");
    expect(r2.revision).toBe(2);
  });
});

describe("despawnEntity", () => {
  it("removes a spawned entity and bumps the revision", () => {
    const r1 = spawnEntity(initialRoomSession("r", "lobby"), ent("treasure"));
    const r2 = despawnEntity(r1, "treasure");
    expect(r2.entities.treasure).toBeUndefined();
    expect(r2.revision).toBe(2);
  });

  it("is a no-op (same ref) when the entity was not spawned", () => {
    const r1 = initialRoomSession("r", "lobby");
    expect(despawnEntity(r1, "ghost")).toBe(r1);
  });
});

describe("snapshot", () => {
  it("captures the session as a player array at the current revision", () => {
    let r = initialRoomSession("r", "lobby");
    r = addPlayer(r, { id: "p1", position: at(1, 0, 0) });
    r = addPlayer(r, { id: "p2", position: at(0, 0, 1) });
    r = setWorld(r, "score", 3);
    const snap = snapshot(r);
    expect(snap).toEqual({
      roomId: "r",
      currentScene: "lobby",
      world: { score: 3 },
      entities: [],
      players: [
        { id: "p1", position: [1, 0, 0] },
        { id: "p2", position: [0, 0, 1] },
      ],
      revision: r.revision,
    });
  });

  it("is decoupled from later mutations (deep copy)", () => {
    let r = addPlayer(initialRoomSession("r", "lobby"), {
      id: "p1",
      position: at(1, 2, 3),
    });
    r = setWorld(r, "score", 1);
    const snap = snapshot(r);
    // Mutate the session further; the earlier snapshot must not change.
    r = setWorld(r, "score", 99);
    r = addPlayer(r, { id: "p2", position: at(0, 0, 0) });
    expect(snap.world).toEqual({ score: 1 });
    expect(snap.players).toEqual([{ id: "p1", position: [1, 2, 3] }]);
    // Mutating the snapshot's own arrays must not corrupt the live session.
    snap.players[0]!.position[0] = -1;
    expect(r.players.p1!.position[0]).toBe(1);
  });

  it("captures spawned entities as a deep-copied array decoupled from the session", () => {
    let r = initialRoomSession("r", "lobby");
    // One full transform (rotation + scale) and one bare (position only) so the
    // snapshot deep-copy exercises both the present and absent optional fields.
    r = spawnEntity(r, ent("relic", {
      transform: { position: [1, 2, 3], rotation: [0, 1, 0], scale: [2, 2, 2] },
    }));
    r = spawnEntity(r, ent("crate"));
    const snap = snapshot(r);
    expect(snap.entities).toEqual([
      { id: "relic", model: "relic.glb", transform: { position: [1, 2, 3], rotation: [0, 1, 0], scale: [2, 2, 2] } },
      { id: "crate", model: "crate.glb", transform: { position: [0, 0, 0] } },
    ]);
    // Despawn + mutate the snapshot; the earlier capture must stand alone.
    r = despawnEntity(r, "relic");
    snap.entities[0]!.transform.position[0] = -99;
    expect(snap.entities[0]?.transform.position[0]).toBe(-99);
    expect(r.entities.relic).toBeUndefined();
  });
});

describe("reconcile — FR-X6 reconnect", () => {
  it("requires a re-sync when the local scene is stale", () => {
    const snap = snapshot(switchScene(initialRoomSession("r", "lobby"), "hall"));
    expect(reconcile("lobby", snap)).toEqual({
      resyncScene: true,
      targetScene: "hall",
    });
  });

  it("requires no scene re-sync when already on the authoritative scene", () => {
    const snap = snapshot(initialRoomSession("r", "lobby"));
    expect(reconcile("lobby", snap)).toEqual({
      resyncScene: false,
      targetScene: "lobby",
    });
  });
});

describe("needsResync", () => {
  it("is true when the client revision lags the snapshot", () => {
    const snap = snapshot(setWorld(initialRoomSession("r", "lobby"), "score", 1));
    expect(needsResync(0, snap)).toBe(true);
  });

  it("is false when revisions match exactly", () => {
    const snap = snapshot(setWorld(initialRoomSession("r", "lobby"), "score", 1));
    expect(needsResync(snap.revision, snap)).toBe(false);
  });
});

describe("FR-X7 late join", () => {
  it("hands a joiner the current scene and world without replay", () => {
    let r: RoomSession = initialRoomSession("r", "lobby");
    r = switchScene(r, "hall");
    r = setWorld(r, "doorOpen", true);
    r = addPlayer(r, { id: "host", position: at(0, 0, 0) });
    // The joiner simply adopts the snapshot — no event history needed.
    const snap = snapshot(r);
    expect(snap.currentScene).toBe("hall");
    expect(snap.world).toEqual({ doorOpen: true });
    expect(reconcile("lobby", snap).targetScene).toBe("hall");
  });
});
