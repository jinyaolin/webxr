import { z } from "zod";
import { Vec3Schema } from "../scene-schema/scene-schema.js";
import type { Vec3, Transform } from "../scene-schema/scene-schema.js";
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
} from "../room-snapshot/room-session.js";
import type {
  RoomSession,
  RoomSnapshot,
  WorldValue,
} from "../room-snapshot/room-session.js";
import { ScriptPrimitiveSchema } from "../script-primitives/script-primitives.js";
import type { ScriptPrimitive } from "../script-primitives/script-primitives.js";
import {
  SceneSwitchCoordinator,
} from "../scene-sync/scene-switch-coordinator.js";
import type { Broadcast, AbortReason } from "../scene-sync/scene-switch-coordinator.js";

/**
 * Pure, socket-free brain of the Phase 0 room server (FR-S*, spec §3.2 /
 * §3.2.1). It wires the two pieces we already proved out headlessly — the
 * durable `RoomSession` (room-snapshot: who's present, which scene, world
 * state) and the transient `SceneSwitchCoordinator` (scene-sync: the all-ready
 * switch handshake) — and turns inbound client messages into a list of
 * `Directive`s for a transport to carry out. No `ws`, no clock, no I/O: time is
 * injected as `now`, so the whole thing is deterministic and lives at test
 * pyramid tier T1 (§5.2). The thin `ws` layer (websocket-room-server.ts) is the
 * only un-unit-testable seam above this.
 *
 * Security boundary: every inbound message is parsed against
 * `ClientMessageSchema` before it reaches this logic — untrusted bytes never
 * become authoritative state un-validated (必守原則: 未驗證內容不得上線).
 */

/** Default handshake deadline: a switch aborts if not everyone is ready in time. */
export const DEFAULT_SWITCH_TIMEOUT_MS = 10_000;

/** Inbound, UNTRUSTED client → server messages. Validated at the boundary. */
export const ClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("join"),
    playerId: z.string().min(1),
    position: Vec3Schema.optional(),
  }),
  z.object({ type: z.literal("ready"), scene: z.string().min(1) }),
  // A player reports they CANNOT prepare the incoming scene (missing assets /
  // not in their catalog). Lets the room abort the switch early instead of
  // waiting out the full deadline — the inverse signal of `ready`.
  z.object({ type: z.literal("cannotPrepare"), scene: z.string().min(1) }),
  z.object({ type: z.literal("requestSwitch"), toScene: z.string().min(1) }),
  // A player reports their new pose (FR-X4 玩家位置即時同步). Carries only the
  // position — the playerId comes from the socket↔player binding in the transport,
  // exactly like `ready`/`cannotPrepare`/`requestSwitch`/`intent` (only `join`
  // carries an explicit playerId). The server is authoritative: it applies the
  // move to its session and re-broadcasts it as `playerMoved` to the room.
  z.object({ type: z.literal("move"), position: Vec3Schema }),
  // A Layer 2 sandbox-eval emitted an authoritative primitive; the server (not
  // the client) arbitrates it. The primitive is re-validated against the SAME
  // whitelist the sandbox used — an untrusted client cannot widen the vocabulary.
  z.object({ type: z.literal("intent"), primitive: ScriptPrimitiveSchema }),
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/**
 * A room's lifecycle stage. `waiting` = the room is collecting players in its
 * lobby and scene switches are refused; `active` = the host has started it and
 * the all-ready switch handshake is live. Single-room `RoomServerLogic` has no
 * notion of this — the phase is owned by the multi-room `RoomRegistry`
 * (room-registry) layer above it — but it rides the wire as a `ServerMessage`,
 * so the type lives here with the rest of the outbound contract.
 */
export type RoomPhase = "waiting" | "active";

/**
 * Why a requested scene switch was refused outright (no handshake started).
 * `not_deployable` = the deploy gate rejected un-approved/invalid content;
 * `room_not_started` = the room is still in its `waiting` lobby phase.
 */
export type SwitchRejectReason = "not_deployable" | "room_not_started";

/** Outbound server → client messages (we emit these, so they're trusted). */
export type ServerMessage =
  | { type: "welcome"; snapshot: RoomSnapshot }
  | { type: "prepareScene"; scene: string }
  | { type: "commitScene"; scene: string }
  | { type: "abortSwitch"; scene: string; reason: AbortReason }
  | { type: "switchRejected"; scene: string; reason: SwitchRejectReason }
  | { type: "roomPhase"; phase: RoomPhase; host: string | null }
  | { type: "worldSet"; key: string; value: WorldValue }
  | { type: "spawn"; id: string; model: string; transform: Transform }
  | { type: "despawn"; id: string }
  // A player's authoritative pose update (FR-X4), re-broadcast to the room so
  // everyone can render the remote avatar. Throttled (non-per-frame) over WS; a
  // higher-frequency channel (WebRTC DataChannel) is a LATER upgrade (spec §3.2).
  | { type: "playerMoved"; playerId: string; position: Vec3 }
  // A player left the room (FR-X4 presence sync): the inverse of a player
  // appearing in a welcome snapshot / playerMoved. Broadcast so everyone drops
  // the remote avatar. Emitted ONLY when the player was actually present — a
  // stale-socket close after a reconnect removes nobody, so it stays silent and
  // never evicts the freshly-reconnected player's avatar from anyone's view.
  | { type: "playerLeft"; playerId: string }
  // A multi-room join was refused because the room is at its player cap (§5.1).
  // Like `roomPhase`, this is a `RoomRegistry`-owned refusal: single-room
  // `RoomServerLogic` never emits it (it has no membership cap), but it rides the
  // same outbound contract, so the type lives here with the rest of it.
  | { type: "roomFull"; room: string; capacity: number }
  | { type: "error"; message: string };

/**
 * What the logic asks the transport to do. `send` targets one player, `broadcast`
 * goes to everyone in the room, `armTimeout` schedules a `handleTimeout(now)`
 * call once the wall clock reaches `deadline`.
 */
export type Directive =
  | { kind: "send"; to: string; message: ServerMessage }
  | { kind: "broadcast"; message: ServerMessage }
  | { kind: "armTimeout"; deadline: number };

/**
 * The deploy gate the room consults before moving everyone to a new scene
 * (必守原則「核可後始可下發」, FR-R* / FR-S2). A `PublishRegistry` (scene-publishing)
 * satisfies this interface structurally — inject one and the room refuses to
 * switch to any scene whose content has not cleared review + validation. The
 * default permits every scene, so the Phase 0 demo and tests that don't model a
 * review pipeline are unaffected.
 */
export interface SceneGate {
  /** Whether the room may switch the whole room to this scene id (approved + valid). */
  canDeploy(sceneId: string): boolean;
}

/** Permissive default: every scene is deployable (no review gate wired in). */
const ALLOW_ALL_GATE: SceneGate = { canDeploy: () => true };

const ORIGIN: Vec3 = [0, 0, 0];

export class RoomServerLogic {
  private session: RoomSession;
  private readonly coordinator: SceneSwitchCoordinator;
  private readonly switchTimeoutMs: number;
  private readonly gate: SceneGate;

  constructor(
    roomId: string,
    initialScene: string,
    switchTimeoutMs: number = DEFAULT_SWITCH_TIMEOUT_MS,
    gate: SceneGate = ALLOW_ALL_GATE,
  ) {
    this.session = initialRoomSession(roomId, initialScene);
    this.coordinator = new SceneSwitchCoordinator(initialScene);
    this.switchTimeoutMs = switchTimeoutMs;
    this.gate = gate;
  }

  /** The scene the room is authoritatively on right now. */
  get currentScene(): string {
    return this.session.currentScene;
  }

  /**
   * A player joins (or rejoins). They adopt the room's CURRENT scene + world via
   * the welcome snapshot — no event replay (FR-X7 late join / FR-X6 reconnect).
   *
   * If a scene-switch handshake is mid-flight, the newcomer is folded into it
   * (`playerJoined`): they get a targeted `prepareScene` for the incoming scene
   * and are now awaited like everyone else. Without this the switch could commit
   * without them and strand them on the old scene — breaking the all-ready
   * guarantee. (The original deadline still bounds the switch, so a latecomer who
   * can't get ready in time simply lets it abort — the whole room stays put.)
   */
  handleJoin(playerId: string, position?: Vec3): Directive[] {
    this.session = addPlayer(this.session, { id: playerId, position: position ?? ORIGIN });
    const directives: Directive[] = [
      { kind: "send", to: playerId, message: { type: "welcome", snapshot: snapshot(this.session) } },
    ];
    for (const b of this.coordinator.dispatch({ type: "playerJoined", playerId })) {
      if (b.type === "prepareScene") {
        directives.push({ kind: "send", to: playerId, message: { type: "prepareScene", scene: b.scene } });
      }
    }
    return directives;
  }

  /** A player asks to move the whole room to `toScene` (authoritative intent). */
  handleRequestSwitch(toScene: string, now: number): Directive[] {
    // Deploy gate (必守原則「核可後始可下發」): refuse to move the room onto a scene
    // whose content hasn't cleared review + validation. The request is rejected
    // outright — no handshake starts, the room stays on its current scene — so a
    // player (or a Layer 2 `loadScene` intent, which funnels through here too)
    // can never push everyone onto un-approved content.
    if (!this.gate.canDeploy(toScene)) {
      return [
        {
          kind: "broadcast",
          message: { type: "switchRejected", scene: toScene, reason: "not_deployable" },
        },
      ];
    }
    const players = Object.keys(this.session.players);
    const deadline = now + this.switchTimeoutMs;
    const broadcasts = this.coordinator.dispatch({
      type: "requestSwitch",
      toScene,
      players,
      deadline,
    });
    const directives = this.toDirectives(broadcasts);
    // Arm a timeout only when THIS request actually started a handshake — i.e. it
    // broadcast a `prepareScene`. Checking `coordinator.state.phase === "preparing"`
    // instead would also fire for a *duplicate* request while a handshake is
    // already in flight (the coordinator NO_CHANGEs it, but the phase is still
    // "preparing"), arming a redundant timer with a later deadline. That timer is
    // harmless (the coordinator's `tick` deadline guard makes timeouts idempotent,
    // so the earliest one aborts on time and the rest no-op), but leaving it
    // un-armed keeps exactly one timer per in-flight switch.
    if (broadcasts.some((b) => b.type === "prepareScene")) {
      directives.push({ kind: "armTimeout", deadline });
    }
    return directives;
  }

  /**
   * A player reports a new pose (FR-X4 玩家位置即時同步). The server is authoritative:
   * it applies the move to its session — which only touches an EXISTING player, so
   * a move racing ahead of (or trailing) the player's presence is a no-op and
   * never conjures a ghost — and broadcasts `playerMoved` to the whole room
   * (including the originator; the client ignores its own echo). A move that
   * doesn't change the position is a no-op: no session bump, no broadcast, so an
   * idle client re-sending its pose generates no traffic. Broadcasting (not
   * targeted-exclude) keeps it uniform with worldSet/spawn/despawn and lets a
   * late-joiner's welcome snapshot carry every player's live pose.
   */
  handleMove(playerId: string, position: Vec3): Directive[] {
    const next = movePlayer(this.session, playerId, position);
    if (next === this.session) return [];
    this.session = next;
    return [
      { kind: "broadcast", message: { type: "playerMoved", playerId, position } },
    ];
  }

  /**
   * Arbitrate a Layer 2 authoritative intent (§3.2.1). The server is the only
   * place an untrusted script's authoritative primitive becomes real state:
   *
   *   - `worldSet` / `spawn` / `despawn` mutate this room's session and broadcast
   *     the change to everyone (only when it actually changed state — a no-op
   *     mutation produces no broadcast and no revision bump).
   *   - `loadScene` is NOT applied directly: it routes through the all-ready
   *     switch handshake (`handleRequestSwitch`) so nobody is stranded mid-switch.
   *   - presentational ops (`playAnim` / `playSound` / `setVisible`) never reach
   *     the server as intents — the client runs them locally — so if one slips
   *     through the boundary we simply ignore it.
   */
  handleIntent(primitive: ScriptPrimitive, now: number): Directive[] {
    switch (primitive.op) {
      case "worldSet": {
        const next = setWorld(this.session, primitive.key, primitive.value);
        if (next === this.session) return [];
        this.session = next;
        return [
          {
            kind: "broadcast",
            message: { type: "worldSet", key: primitive.key, value: primitive.value },
          },
        ];
      }
      case "spawn": {
        const next = spawnEntity(this.session, {
          id: primitive.id,
          model: primitive.model,
          transform: primitive.transform,
        });
        if (next === this.session) return [];
        this.session = next;
        return [
          {
            kind: "broadcast",
            message: {
              type: "spawn",
              id: primitive.id,
              model: primitive.model,
              transform: primitive.transform,
            },
          },
        ];
      }
      case "despawn": {
        const next = despawnEntity(this.session, primitive.id);
        if (next === this.session) return [];
        this.session = next;
        return [{ kind: "broadcast", message: { type: "despawn", id: primitive.id } }];
      }
      case "loadScene":
        return this.handleRequestSwitch(primitive.sceneId, now);
      case "playAnim":
      case "playSound":
      case "setVisible":
        return [];
    }
  }

  /** A player reports ready for `scene`; the last one commits the switch. */
  handleReady(playerId: string, scene: string): Directive[] {
    return this.toDirectives(
      this.coordinator.dispatch({ type: "playerReady", playerId, scene }),
    );
  }

  /**
   * A player reports they CANNOT prepare `scene` (missing assets / not in their
   * catalog) — the inverse of `handleReady`. Rather than let the room sit blocked
   * until the deadline aborts it (wasting the whole timeout window against the
   * "<1s switch" goal), the coordinator aborts the switch NOW and keeps everyone
   * on the current scene together. Guarded inside the reducer: only an expected
   * player, only for the in-flight target scene, has any effect.
   */
  handleCannotPrepare(playerId: string, scene: string): Directive[] {
    return this.toDirectives(
      this.coordinator.dispatch({ type: "playerCannotPrepare", playerId, scene }),
    );
  }

  /**
   * A player disconnects: drop presence, broadcast `playerLeft` so everyone
   * removes their remote avatar (FR-X4 presence sync), and stop letting them
   * block a switch. The broadcast fires ONLY when the player was actually
   * present — `removePlayer` is a no-op (same ref) for an absent player, so a
   * stale-socket close after a reconnect (where the live socket keeps the
   * player) emits no phantom leave. We always still dispatch `playerLeft` to the
   * coordinator so a departing straggler can't keep blocking an in-flight
   * switch. Order: presence-removal first (the cause), then any handshake
   * consequence the departure unblocks (the effect, e.g. a now-unblocked commit).
   */
  handleLeave(playerId: string): Directive[] {
    const next = removePlayer(this.session, playerId);
    const removed = next !== this.session;
    this.session = next;
    const directives: Directive[] = [];
    if (removed) {
      directives.push({ kind: "broadcast", message: { type: "playerLeft", playerId } });
    }
    directives.push(
      ...this.toDirectives(this.coordinator.dispatch({ type: "playerLeft", playerId })),
    );
    return directives;
  }

  /** The armed deadline fired: abort the switch if the room isn't all-ready. */
  handleTimeout(now: number): Directive[] {
    return this.toDirectives(this.coordinator.dispatch({ type: "tick", now }));
  }

  /**
   * Map coordinator broadcasts to transport directives, keeping the durable
   * session's `currentScene` in lock-step on every commit (so a later joiner's
   * snapshot reflects the switch).
   */
  private toDirectives(broadcasts: readonly Broadcast[]): Directive[] {
    const out: Directive[] = [];
    for (const b of broadcasts) {
      switch (b.type) {
        case "prepareScene":
          out.push({ kind: "broadcast", message: { type: "prepareScene", scene: b.scene } });
          break;
        case "commitScene":
          this.session = switchScene(this.session, b.scene);
          out.push({ kind: "broadcast", message: { type: "commitScene", scene: b.scene } });
          break;
        case "abortSwitch":
          out.push({
            kind: "broadcast",
            message: { type: "abortSwitch", scene: b.scene, reason: b.reason },
          });
          break;
      }
    }
    return out;
  }
}
