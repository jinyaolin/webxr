import { z } from "zod";
import { Vec3Schema } from "../scene-schema/scene-schema.js";
import type { Vec3, Transform } from "../scene-schema/scene-schema.js";
import {
  initialRoomSession,
  addPlayer,
  removePlayer,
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
import type { Broadcast } from "../scene-sync/scene-switch-coordinator.js";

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
  z.object({ type: z.literal("requestSwitch"), toScene: z.string().min(1) }),
  // A Layer 2 sandbox-eval emitted an authoritative primitive; the server (not
  // the client) arbitrates it. The primitive is re-validated against the SAME
  // whitelist the sandbox used — an untrusted client cannot widen the vocabulary.
  z.object({ type: z.literal("intent"), primitive: ScriptPrimitiveSchema }),
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/** Outbound server → client messages (we emit these, so they're trusted). */
export type ServerMessage =
  | { type: "welcome"; snapshot: RoomSnapshot }
  | { type: "prepareScene"; scene: string }
  | { type: "commitScene"; scene: string }
  | { type: "abortSwitch"; scene: string; reason: "timeout" }
  | { type: "worldSet"; key: string; value: WorldValue }
  | { type: "spawn"; id: string; model: string; transform: Transform }
  | { type: "despawn"; id: string }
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

const ORIGIN: Vec3 = [0, 0, 0];

export class RoomServerLogic {
  private session: RoomSession;
  private readonly coordinator: SceneSwitchCoordinator;
  private readonly switchTimeoutMs: number;

  constructor(
    roomId: string,
    initialScene: string,
    switchTimeoutMs: number = DEFAULT_SWITCH_TIMEOUT_MS,
  ) {
    this.session = initialRoomSession(roomId, initialScene);
    this.coordinator = new SceneSwitchCoordinator(initialScene);
    this.switchTimeoutMs = switchTimeoutMs;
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
    const players = Object.keys(this.session.players);
    const deadline = now + this.switchTimeoutMs;
    const broadcasts = this.coordinator.dispatch({
      type: "requestSwitch",
      toScene,
      players,
      deadline,
    });
    const directives = this.toDirectives(broadcasts);
    // Only a started (not trivially-committed) handshake needs a timeout armed.
    if (this.coordinator.state.phase === "preparing") {
      directives.push({ kind: "armTimeout", deadline });
    }
    return directives;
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

  /** A player disconnects: drop presence and stop letting them block a switch. */
  handleLeave(playerId: string): Directive[] {
    this.session = removePlayer(this.session, playerId);
    return this.toDirectives(this.coordinator.dispatch({ type: "playerLeft", playerId }));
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
