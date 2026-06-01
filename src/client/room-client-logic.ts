import { z } from "zod";
import { TransformSchema, Vec3Schema, type Scene, type Vec3 } from "../scene-schema/scene-schema.js";
import { interpretEvent, applyEffects } from "../interpreter/interpret.js";
import type { RuntimeEvent, SceneRuntime, Command } from "../interpreter/interpret.js";
import type { XrSceneHost } from "../runtime/fake-scene-runtime.js";
import type { ClientMessage, RoomPhase } from "../server/room-server-logic.js";
import { WorldValueSchema } from "../script-primitives/script-primitives.js";
import type { AuthoritativeIntent } from "../script-primitives/script-primitives.js";
import type { WorldValue } from "../room-snapshot/room-session.js";

/**
 * Pure, socket-free client brain — the mirror image of `RoomServerLogic`. It
 * turns inbound server messages into actions on a local `XrSceneHost` (Babylon
 * adapter or fake) and turns local interactions into outbound `ClientMessage`s.
 * No `ws`, no clock: everything is driven by messages, so the whole
 * server↔client loop can be exercised headlessly (pair this with `RoomServerLogic`
 * or drive it over real sockets via `WebSocketRoomClient`).
 *
 * Authoritative-state routing (spec §3.2.1) lives here on the client side: a
 * local `loadScene` intent is NEVER applied locally — it becomes a
 * `requestSwitch` to the server, which runs the all-ready handshake and tells
 * everyone to commit together. Presentational effects run on the host at once.
 *
 * The server speaks in scene *ids* (the authoritative unit); the client resolves
 * those ids to scene *content* through a `SceneCatalog` (the Phase 0 stand-in for
 * asset delivery). If a scene isn't in the catalog the client can't build it, so
 * it withholds `ready` — which makes the room safely abort rather than strand a
 * player on assets they don't have.
 */

/** The id/model/transform an authoritative `spawn` carries (also a snapshot entity). */
const SpawnEntitySchema = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
  transform: TransformSchema,
});

/** A player's presence in the welcome snapshot (FR-X4 / FR-X7): id + live pose. */
const PlayerPresenceSchema = z.object({
  id: z.string().min(1),
  position: Vec3Schema,
});

/** Inbound server → client messages, validated at the network boundary. */
export const ServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    // The snapshot also carries roomId/players/revision (kept via passthrough); we
    // validate only the fields the client consumes — scene, world, spawned entities.
    snapshot: z
      .object({
        currentScene: z.string().min(1),
        world: z.record(z.string(), WorldValueSchema).optional(),
        entities: z.array(SpawnEntitySchema).optional(),
        // Present players' live poses (FR-X4): a late-joiner seeds its remote-avatar
        // map from these so it renders everyone already in the room, not just those
        // who happen to move after it arrives.
        players: z.array(PlayerPresenceSchema).optional(),
      })
      .passthrough(),
  }),
  z.object({ type: z.literal("prepareScene"), scene: z.string().min(1) }),
  z.object({ type: z.literal("commitScene"), scene: z.string().min(1) }),
  z.object({
    type: z.literal("abortSwitch"),
    scene: z.string().min(1),
    reason: z.enum(["timeout", "cannot_prepare"]),
  }),
  z.object({
    type: z.literal("switchRejected"),
    scene: z.string().min(1),
    // `not_deployable` = the deploy gate rejected un-approved content; `room_not_started`
    // = a multi-room lobby is still `waiting` (the host hasn't pressed Start). Both are
    // purely informational to the client — the room simply never committed.
    reason: z.enum(["not_deployable", "room_not_started"]),
  }),
  // Multi-room lobby status (room-registry): which phase the room is in and who hosts
  // it. Informational — the client surfaces it on the HUD; single-room servers never
  // send it, so the union stays a superset and the single-room path is unaffected.
  z.object({
    type: z.literal("roomPhase"),
    phase: z.enum(["waiting", "active"]),
    host: z.string().min(1).nullable(),
  }),
  z.object({ type: z.literal("worldSet"), key: z.string().min(1), value: WorldValueSchema }),
  SpawnEntitySchema.extend({ type: z.literal("spawn") }),
  z.object({ type: z.literal("despawn"), id: z.string().min(1) }),
  // Another player's authoritative pose update (FR-X4 玩家位置即時同步). The client
  // tracks remote poses for avatar rendering; its OWN echo (playerId === self) is
  // ignored, since the local camera is the source of truth for the local avatar.
  z.object({ type: z.literal("playerMoved"), playerId: z.string().min(1), position: Vec3Schema }),
  // A player left the room (FR-X4 presence sync): the inverse of playerMoved. The
  // client drops their remote pose so the page disposes the avatar. Both the
  // single-room and multi-room servers broadcast it on disconnect.
  z.object({ type: z.literal("playerLeft"), playerId: z.string().min(1) }),
  // A multi-room join was refused because the room is at its player cap (§5.1).
  // Informational — the join simply didn't take; the client stays unjoined (the
  // UI can surface "room full"). Single-room servers never send it (no cap), so
  // the union stays a superset.
  z.object({ type: z.literal("roomFull"), room: z.string().min(1), capacity: z.number().int() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

/** Resolves an authoritative scene id to its Layer 1 content (asset stand-in). */
export type SceneCatalog = Record<string, Scene>;

export class RoomClientLogic {
  /** The scene currently built on the host (undefined until the first welcome). */
  private current: Scene | undefined;
  /** Replica of the room's shared world map: seeded on welcome, updated by worldSet. */
  private world: Record<string, WorldValue> = {};
  /** Scene ids the server asked for that aren't in our catalog (observability). */
  readonly missingScenes: string[] = [];
  /** The room's lobby phase from the latest `roomPhase` message (multi-room; HUD). */
  private phase: RoomPhase | undefined;
  /** The room's host playerId from the latest `roomPhase` message (`null` if hostless). */
  private hostPlayer: string | null = null;
  /**
   * Live poses of the OTHER players in the room (FR-X4), keyed by playerId — never
   * including self (the local camera is the source of truth for the local avatar).
   * Seeded from the welcome snapshot and kept current by `playerMoved` broadcasts;
   * the page reads it to render remote avatars.
   */
  private readonly remote = new Map<string, Vec3>();

  constructor(
    private readonly playerId: string,
    private readonly host: XrSceneHost,
    private readonly catalog: SceneCatalog,
  ) {}

  get currentSceneId(): string | undefined {
    return this.current?.sceneId;
  }

  /** The room's lobby phase (multi-room), or undefined before the first `roomPhase`. */
  get roomPhase(): RoomPhase | undefined {
    return this.phase;
  }

  /** The room's host playerId (multi-room), or `null` if the room is hostless. */
  get roomHost(): string | null {
    return this.hostPlayer;
  }

  /** The client's replica of the authoritative shared world state. */
  get worldState(): Readonly<Record<string, WorldValue>> {
    return this.world;
  }

  /** Live poses of the other players in the room (FR-X4) for remote-avatar rendering. */
  get remotePlayers(): ReadonlyMap<string, Vec3> {
    return this.remote;
  }

  /** First thing to send once connected: announce presence to the room. */
  join(position?: Vec3): ClientMessage {
    return position === undefined
      ? { type: "join", playerId: this.playerId }
      : { type: "join", playerId: this.playerId, position };
  }

  /**
   * Report the local player's new pose to the server (FR-X4 玩家位置即時同步). The
   * caller is expected to THROTTLE this (the page samples its camera a few times a
   * second, not per-frame) — spec §3.2 keeps high-frequency position sync off the
   * WS path; a per-frame firehose would belong on a WebRTC DataChannel (LATER).
   * The playerId is implicit (the socket binding), so only the position rides the
   * wire. The server applies it authoritatively and re-broadcasts `playerMoved`.
   */
  move(position: Vec3): ClientMessage {
    return { type: "move", position };
  }

  /** Handle one server message: drive the host, return any outbound replies. */
  receive(raw: unknown): ClientMessage[] {
    const parsed = ServerMessageSchema.safeParse(raw);
    if (!parsed.success) return [];
    const message = parsed.data;
    switch (message.type) {
      case "welcome": {
        // Adopt the authoritative world, then build the scene and replay any
        // entities spawned in it (late join, FR-X7) — only if we hold its assets.
        this.world = { ...(message.snapshot.world ?? {}) };
        // Seed remote-avatar poses from the snapshot (FR-X4): a late-joiner renders
        // everyone already present, not just those who move after it arrives. Self
        // is skipped — the local camera owns the local avatar.
        this.remote.clear();
        for (const p of message.snapshot.players ?? []) {
          if (p.id !== this.playerId) this.remote.set(p.id, p.position);
        }
        if (this.show(message.snapshot.currentScene)) {
          for (const e of message.snapshot.entities ?? []) {
            this.host.spawn({ id: e.id, model: e.model, transform: e.transform });
          }
        }
        return [];
      }
      case "prepareScene": {
        // Only confirm ready once we actually hold the scene's assets. If we
        // don't, report `cannotPrepare` so the room can abort the switch NOW
        // (and keep everyone together on the current scene) instead of waiting
        // out the full deadline — the "<1s switch" goal can't afford a stalled
        // 10s timeout just because one player is missing an asset.
        if (this.catalog[message.scene] === undefined) {
          this.missingScenes.push(message.scene);
          return [{ type: "cannotPrepare", scene: message.scene }];
        }
        return [{ type: "ready", scene: message.scene }];
      }
      case "commitScene":
        // A real switch clears spawned entities (the server cleared its own), so
        // loadScene alone is enough — no replay.
        this.show(message.scene);
        return [];
      case "roomPhase":
        // Multi-room lobby status — adopt it for the HUD; nothing to drive on the
        // host (the room stays on whatever scene it's on).
        this.phase = message.phase;
        this.hostPlayer = message.host;
        return [];
      case "worldSet":
        this.world[message.key] = message.value;
        return [];
      case "playerMoved":
        // Track the remote pose for avatar rendering; ignore our own echo (the
        // server broadcasts to everyone, including the originator).
        if (message.playerId !== this.playerId) {
          this.remote.set(message.playerId, message.position);
        }
        return [];
      case "playerLeft":
        // A player disconnected: forget their pose so the page disposes the
        // avatar on its next syncRemoteAvatars pass (FR-X4 presence removal).
        this.remote.delete(message.playerId);
        return [];
      case "spawn":
        this.host.spawn({ id: message.id, model: message.model, transform: message.transform });
        return [];
      case "despawn":
        this.host.despawn(message.id);
        return [];
      case "abortSwitch":
      case "switchRejected":
      case "roomFull":
      case "error":
        // Nothing to undo locally — the room simply never received a commit (or the
        // join never took, for `roomFull`), so we stay on the current scene. These
        // are informational: the UI can surface "that scene isn't approved yet" or
        // "the room is full" to whoever triggered it.
        return [];
    }
  }

  /**
   * Raise a local interaction. Presentational effects run on the host
   * immediately; a scene-change effect is routed to the server as an
   * authoritative `requestSwitch` (never applied locally).
   */
  interact(event: RuntimeEvent): ClientMessage[] {
    if (this.current === undefined) return [];
    const outbound: ClientMessage[] = [];
    const routed: SceneRuntime = {
      playAnim: (target, clip, loop) => this.host.playAnim(target, clip, loop),
      playSound: (sound, volume) => this.host.playSound(sound, volume),
      setVisible: (target, visible) => this.host.setVisible(target, visible),
      sendSceneChangeIntent: (sceneId) => {
        outbound.push({ type: "requestSwitch", toScene: sceneId });
      },
    };
    applyEffects(interpretEvent(this.current, event), routed);
    return outbound;
  }

  /**
   * Dispatch a Layer 2 sandbox-eval's routed output (the §3.2.1 *send* half, the
   * mirror of `interact`). The presentational `commands` run on the host at once —
   * the very same `SceneRuntime` surface a Layer 1 interpret uses — while each
   * authoritative `intent` becomes an outbound `{ type: "intent", primitive }` for
   * the server to validate, arbitrate and broadcast; an intent is NEVER applied
   * locally (a `loadScene` rides the all-ready handshake server-side, not a local
   * switch). Accepts the split shape `runSandbox`/`routePrimitives` produce; the
   * `rejected`/quota accounting they also carry is the sandbox adapter's concern,
   * so it is ignored here.
   */
  dispatchScript(routing: {
    commands: readonly Command[];
    intents: readonly AuthoritativeIntent[];
  }): ClientMessage[] {
    applyEffects(routing.commands, this.host);
    return routing.intents.map(toIntentMessage);
  }

  /** Build `sceneId` on the host; returns whether we held its assets (false ⇒ withheld). */
  private show(sceneId: string): boolean {
    const scene = this.catalog[sceneId];
    if (scene === undefined) {
      this.missingScenes.push(sceneId);
      return false;
    }
    this.host.loadScene(scene);
    this.current = scene;
    return true;
  }
}

/**
 * Strip a classified {@link AuthoritativeIntent} back to its wire primitive and
 * wrap it as an `intent` client message. The server re-validates that primitive
 * against the SAME `ScriptPrimitiveSchema` whitelist, so the trip is round-safe.
 */
function toIntentMessage(intent: AuthoritativeIntent): ClientMessage {
  switch (intent.op) {
    case "worldSet":
      return { type: "intent", primitive: { op: "worldSet", key: intent.key, value: intent.value } };
    case "loadScene":
      return { type: "intent", primitive: { op: "loadScene", sceneId: intent.sceneId } };
    case "spawn":
      return {
        type: "intent",
        primitive: { op: "spawn", id: intent.id, model: intent.model, transform: intent.transform },
      };
    case "despawn":
      return { type: "intent", primitive: { op: "despawn", id: intent.id } };
  }
}
