import type { Vec3, Transform } from "../scene-schema/scene-schema.js";

/**
 * Authoritative room session snapshot for late-join & reconnect
 * (FR-X6/FR-X7/FR-S9, spec §3.2 多人同步, verified headlessly per §5.2 tier T1).
 *
 * The server holds one of these per room as the authoritative truth: which scene
 * the room is on, the shared world state (score / progress flags / held items),
 * the entities spawned at runtime in that scene, and who is present. It serves two
 * recovery paths that the all-ready switch handshake (see scene-switch-coordinator)
 * does NOT cover:
 *
 *   - **Late join (FR-X7)** — a player connecting mid-session adopts the room's
 *     CURRENT scene + world directly. No event replay: the snapshot IS the state.
 *   - **Reconnect after a drop (FR-X6)** — a player who dropped (possibly during a
 *     scene switch) reconciles their stale local scene against the snapshot and
 *     re-syncs to the authoritative `currentScene` if they diverged.
 *
 * Every mutation is immutable (returns a new session) and bumps a monotonic
 * `revision`, which is the single source of truth for "are you up to date?".
 * No clock or I/O — time/order is expressed purely through revisions.
 *
 * Naming note: scene-switch-coordinator already owns `RoomState`/`initialRoomState`
 * (the transient handshake FSM); this is the durable session, hence `RoomSession`.
 */

/** A value the shared world map can hold (authoritative game state). */
export type WorldValue = number | string | boolean;

/** A present player's authoritative presence in the current scene. */
export interface PlayerPresence {
  id: string;
  /** Position in the current scene's coordinate space. */
  position: Vec3;
}

/**
 * An entity the room spawned at runtime via a Layer 2 `spawn` intent — the
 * authoritative lifecycle the server tracks on top of the scene's declared
 * entities, so a late-joiner's snapshot includes everything `spawn`/`despawn`
 * mutated since the scene loaded. Shape-compatible with the `spawn` primitive
 * (id/model/transform); the scene's own `visible`/`triggers` are not part of a
 * runtime spawn.
 */
export interface SpawnedEntity {
  id: string;
  model: string;
  transform: Transform;
}

export interface RoomSession {
  roomId: string;
  /** The scene every present player should be on (authoritative). */
  currentScene: string;
  /** Shared authoritative state: score, progress flags, held items, … */
  world: Record<string, WorldValue>;
  /** Entities spawned at runtime in the current scene (cleared on a scene switch). */
  entities: Record<string, SpawnedEntity>;
  players: Record<string, PlayerPresence>;
  /** Monotonic version; bumped by every mutation. The sync watermark. */
  revision: number;
}

/** A deep-copied, point-in-time capture handed to a joining/reconnecting client. */
export interface RoomSnapshot {
  roomId: string;
  currentScene: string;
  world: Record<string, WorldValue>;
  entities: SpawnedEntity[];
  players: PlayerPresence[];
  revision: number;
}

export function initialRoomSession(
  roomId: string,
  initialScene: string,
): RoomSession {
  return {
    roomId,
    currentScene: initialScene,
    world: {},
    entities: {},
    players: {},
    revision: 0,
  };
}

/** Add or update a player. No-op (same ref) if their presence is unchanged. */
export function addPlayer(
  session: RoomSession,
  player: PlayerPresence,
): RoomSession {
  const existing = session.players[player.id];
  if (existing && samePresence(existing, player)) return session;
  return {
    ...session,
    players: { ...session.players, [player.id]: player },
    revision: session.revision + 1,
  };
}

/** Remove a player. No-op (same ref) if they were not present. */
export function removePlayer(session: RoomSession, playerId: string): RoomSession {
  if (session.players[playerId] === undefined) return session;
  const players = { ...session.players };
  delete players[playerId];
  return { ...session, players, revision: session.revision + 1 };
}

/**
 * Move an EXISTING player to a new position (FR-X4 玩家位置即時同步). Deliberately
 * update-only — unlike `addPlayer` it never creates an absent player: a `move`
 * arriving for someone who hasn't `join`ed (raced ahead of their presence, or
 * after they left) is a no-op rather than a phantom ghost in the session. No-op
 * (same ref) too if the position is unchanged, so an idle client re-sending its
 * pose neither bumps the revision nor triggers a redundant broadcast. A real move
 * bumps the revision so a late-joiner's snapshot carries every player's live pose.
 */
export function movePlayer(
  session: RoomSession,
  playerId: string,
  position: Vec3,
): RoomSession {
  const existing = session.players[playerId];
  if (existing === undefined) return session;
  if (sameVec3(existing.position, position)) return session;
  return {
    ...session,
    players: {
      ...session.players,
      [playerId]: { id: playerId, position: [position[0], position[1], position[2]] },
    },
    revision: session.revision + 1,
  };
}

/**
 * Switch the room's authoritative scene. No-op (same ref) if already there.
 * A real switch clears the runtime-spawned entities: the incoming scene starts
 * from its own declared content, so a late-joiner's snapshot never carries
 * stale spawns from the scene the room just left.
 */
export function switchScene(session: RoomSession, sceneId: string): RoomSession {
  if (session.currentScene === sceneId) return session;
  return {
    ...session,
    currentScene: sceneId,
    entities: {},
    revision: session.revision + 1,
  };
}

/** Set a world value. No-op (same ref) if the value is unchanged. */
export function setWorld(
  session: RoomSession,
  key: string,
  value: WorldValue,
): RoomSession {
  if (Object.prototype.hasOwnProperty.call(session.world, key) && session.world[key] === value) {
    return session;
  }
  return {
    ...session,
    world: { ...session.world, [key]: value },
    revision: session.revision + 1,
  };
}

/** Spawn (or replace) a runtime entity. No-op (same ref) if it is unchanged. */
export function spawnEntity(
  session: RoomSession,
  entity: SpawnedEntity,
): RoomSession {
  const existing = session.entities[entity.id];
  if (existing && sameEntity(existing, entity)) return session;
  return {
    ...session,
    entities: { ...session.entities, [entity.id]: entity },
    revision: session.revision + 1,
  };
}

/** Despawn a runtime entity. No-op (same ref) if it was not spawned. */
export function despawnEntity(session: RoomSession, entityId: string): RoomSession {
  if (session.entities[entityId] === undefined) return session;
  const entities = { ...session.entities };
  delete entities[entityId];
  return { ...session, entities, revision: session.revision + 1 };
}

/** Capture an immutable, deep-copied snapshot to hand to a client. */
export function snapshot(session: RoomSession): RoomSnapshot {
  return {
    roomId: session.roomId,
    currentScene: session.currentScene,
    world: { ...session.world },
    entities: Object.values(session.entities).map(cloneEntity),
    players: Object.values(session.players).map((p) => ({
      id: p.id,
      position: [p.position[0], p.position[1], p.position[2]],
    })),
    revision: session.revision,
  };
}

export interface SceneReconciliation {
  /** True when the client's local scene differs from the authoritative one. */
  resyncScene: boolean;
  /** The scene the client must load (always the authoritative `currentScene`). */
  targetScene: string;
}

/**
 * Reconcile a reconnecting client's local scene against the snapshot (FR-X6).
 * A client that dropped mid-switch may be on a stale scene; this tells them
 * whether — and to what — they must re-sync.
 */
export function reconcile(
  localScene: string,
  snap: RoomSnapshot,
): SceneReconciliation {
  return {
    resyncScene: localScene !== snap.currentScene,
    targetScene: snap.currentScene,
  };
}

/**
 * Whether a client at `localRevision` has fallen behind the snapshot. Revisions
 * match exactly iff the client is current; any mismatch means re-sync world state.
 */
export function needsResync(localRevision: number, snap: RoomSnapshot): boolean {
  return localRevision !== snap.revision;
}

function samePresence(a: PlayerPresence, b: PlayerPresence): boolean {
  return (
    a.id === b.id &&
    a.position[0] === b.position[0] &&
    a.position[1] === b.position[1] &&
    a.position[2] === b.position[2]
  );
}

function sameEntity(a: SpawnedEntity, b: SpawnedEntity): boolean {
  return a.id === b.id && a.model === b.model && sameTransform(a.transform, b.transform);
}

function sameTransform(a: Transform, b: Transform): boolean {
  return (
    sameVec3(a.position, b.position) &&
    sameOptionalVec3(a.rotation, b.rotation) &&
    sameOptionalVec3(a.scale, b.scale)
  );
}

function sameOptionalVec3(a: Vec3 | undefined, b: Vec3 | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return sameVec3(a, b);
}

function sameVec3(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** Deep-copy a spawned entity so a snapshot never aliases the session's live transform. */
function cloneEntity(entity: SpawnedEntity): SpawnedEntity {
  const transform: Transform = {
    position: [entity.transform.position[0], entity.transform.position[1], entity.transform.position[2]],
    ...(entity.transform.rotation !== undefined
      ? { rotation: [entity.transform.rotation[0], entity.transform.rotation[1], entity.transform.rotation[2]] as Vec3 }
      : {}),
    ...(entity.transform.scale !== undefined
      ? { scale: [entity.transform.scale[0], entity.transform.scale[1], entity.transform.scale[2]] as Vec3 }
      : {}),
  };
  return { id: entity.id, model: entity.model, transform };
}
