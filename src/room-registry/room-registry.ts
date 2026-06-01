import {
  RoomServerLogic,
  DEFAULT_SWITCH_TIMEOUT_MS,
} from "../server/room-server-logic.js";
import type {
  Directive,
  ServerMessage,
  SceneGate,
  RoomPhase,
} from "../server/room-server-logic.js";
import type { ScriptPrimitive } from "../script-primitives/script-primitives.js";
import type { Vec3 } from "../scene-schema/scene-schema.js";

/**
 * Pure, socket-free brain of Phase 2 multi-room routing (replaces the Phase 0
 * "single room" simplification). `RoomServerLogic` is the brain of ONE room;
 * this is the brain of MANY — it owns a `Map<roomId, RoomEntry>`, routes each
 * inbound message to the right room's logic, and manages the two things a single
 * room can't know about itself: its lifecycle (lazy-create on first join,
 * recycle when empty) and its lobby phase (waiting → active).
 *
 * Same seam philosophy as everything else in this repo (pure brain + thin
 * transport): no `ws`, no clock, no I/O — `now` is injected, handlers take
 * structured `(roomId, …)` args rather than parsing wire bytes, and every
 * decision is a deterministic T1 unit test (§5.2). The thin transport above
 * (a multi-room `ws` server, or a Colyseus adapter) only has to (a) map each
 * socket to its `{playerId, roomId}`, (b) carry out `RoutedDirective`s — a
 * `broadcast` goes to the sockets of *that room's* members, keyed by `roomId` —
 * and (c) turn `armTimeout` into a real timer that calls back
 * `handleTimeout(roomId, now)`. Colyseus is a LATER transport adapter that
 * *consumes* this brain; it is deliberately not pulled in here (選型未最終定案,
 * and the un-unit-testable surface stays minimal).
 *
 * Room isolation: because every `RoomServerLogic` is independent and every
 * directive is tagged with its `roomId`, traffic from room A can never reach
 * room B — the cross-room leakage the single-room transport's broadcast comment
 * warned about is structurally impossible once routing keys on `roomId`.
 */

/** A transport directive tagged with the room it belongs to. */
export type RoutedDirective = Directive & { roomId: string };

/**
 * Default per-room player cap (spec §5.1: 單一 Room 玩家數上限需可設定，建議起始 8–16).
 * Configurable via {@link RoomRegistryOptions.maxPlayers}; this is the lower end
 * of the spec's suggested starting range.
 */
export const DEFAULT_MAX_PLAYERS = 8;

export interface RoomRegistryOptions {
  /** Initial scene every freshly-created room starts on (its lobby). */
  initialScene?: string;
  /** Handshake deadline forwarded to each room's `RoomServerLogic`. */
  switchTimeoutMs?: number;
  /** Deploy gate forwarded to each room (核可後始可下發); omitted permits every scene. */
  gate?: SceneGate;
  /**
   * Max players per room (spec §5.1, 需可設定). A genuinely new joiner is refused
   * once a room is full; a reconnecting member (already counted) is always
   * admitted. Defaults to {@link DEFAULT_MAX_PLAYERS} (8).
   */
  maxPlayers?: number;
}

/** Per-room state the registry owns above the single-room logic. */
interface RoomEntry {
  /** The single-room brain; the registry never reaches inside it, only delegates. */
  readonly logic: RoomServerLogic;
  /** Lobby lifecycle: `waiting` refuses scene switches; `active` runs normally. */
  phase: RoomPhase;
  /** The player who may `start` the room — the first to join; reassigned on leave. */
  host: string | null;
  /** Logical membership (playerIds), for host reassignment and empty-room recycling. */
  readonly members: Set<string>;
}

export class RoomRegistry {
  private readonly rooms = new Map<string, RoomEntry>();
  private readonly initialScene: string;
  private readonly switchTimeoutMs: number;
  private readonly gate: SceneGate | undefined;
  private readonly maxPlayers: number;

  constructor(options: RoomRegistryOptions = {}) {
    this.initialScene = options.initialScene ?? "lobby";
    this.switchTimeoutMs = options.switchTimeoutMs ?? DEFAULT_SWITCH_TIMEOUT_MS;
    this.gate = options.gate;
    this.maxPlayers = options.maxPlayers ?? DEFAULT_MAX_PLAYERS;
  }

  /** Number of live rooms (an empty room is recycled, so this drops back to 0). */
  get roomCount(): number {
    return this.rooms.size;
  }

  hasRoom(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  /** A room's lobby phase, or `undefined` if no such room exists. */
  phaseOf(roomId: string): RoomPhase | undefined {
    return this.rooms.get(roomId)?.phase;
  }

  /** A room's host playerId (`null` if hostless), or `undefined` if no such room. */
  hostOf(roomId: string): string | null | undefined {
    const entry = this.rooms.get(roomId);
    return entry === undefined ? undefined : entry.host;
  }

  /** A snapshot of a room's members (playerIds), or `undefined` if no such room. */
  membersOf(roomId: string): readonly string[] | undefined {
    const entry = this.rooms.get(roomId);
    return entry === undefined ? undefined : [...entry.members];
  }

  /** The scene a room is authoritatively on, or `undefined` if no such room. */
  currentSceneOf(roomId: string): string | undefined {
    return this.rooms.get(roomId)?.logic.currentScene;
  }

  /**
   * A player joins (or rejoins) `roomId`. The room is lazily created on the
   * first join — the joiner becomes its host — and the joiner adopts the room's
   * current scene/world via the single-room logic's welcome snapshot (which also
   * folds a mid-handshake latecomer into any in-flight switch). We append a
   * targeted `roomPhase` so the newcomer learns whether the room is still in its
   * `waiting` lobby and who the host is.
   *
   * Player cap (§5.1, 需可設定): a genuinely new joiner is refused with a typed
   * `roomFull` once the room is at `maxPlayers`, leaving the room untouched. We
   * check an EXISTING room only — a brand-new room is created lazily by admitting
   * its first member, so it can never be "full" (and a degenerate `maxPlayers: 0`
   * can't strand a stale empty room). A reconnecting member (already counted in
   * `members`) is always re-admitted, since they don't grow the headcount.
   */
  handleJoin(roomId: string, playerId: string, position?: Vec3): RoutedDirective[] {
    const existing = this.rooms.get(roomId);
    if (
      existing !== undefined &&
      !existing.members.has(playerId) &&
      existing.members.size >= this.maxPlayers
    ) {
      return [
        {
          roomId,
          kind: "send",
          to: playerId,
          message: { type: "roomFull", room: roomId, capacity: this.maxPlayers },
        },
      ];
    }
    const entry = existing ?? this.ensureRoom(roomId);
    entry.members.add(playerId);
    if (entry.host === null) entry.host = playerId;
    const directives = this.route(roomId, entry.logic.handleJoin(playerId, position));
    directives.push({ roomId, kind: "send", to: playerId, message: this.phaseMessage(entry) });
    return directives;
  }

  /**
   * The host starts the room: `waiting` → `active`, broadcasting the new phase so
   * everyone leaves the lobby together. Guarded — only the host, only from
   * `waiting` (idempotent: a second start, or a start by a non-host, is a no-op).
   * Until this fires, scene switches are refused (see `handleRequestSwitch`).
   */
  handleStart(roomId: string, playerId: string): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    if (entry.host !== playerId) return [];
    if (entry.phase !== "waiting") return [];
    entry.phase = "active";
    return [{ roomId, kind: "broadcast", message: this.phaseMessage(entry) }];
  }

  /**
   * A player asks to move the whole room to `toScene`. Refused while the room is
   * still `waiting` (everyone stays in the lobby together until the host starts
   * it). Once `active`, this delegates to the single-room logic — which applies
   * its OWN deploy gate (`not_deployable`) and runs the all-ready handshake.
   */
  handleRequestSwitch(roomId: string, toScene: string, now: number): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    if (entry.phase !== "active") {
      return [
        {
          roomId,
          kind: "broadcast",
          message: { type: "switchRejected", scene: toScene, reason: "room_not_started" },
        },
      ];
    }
    return this.route(roomId, entry.logic.handleRequestSwitch(toScene, now));
  }

  /**
   * Arbitrate a Layer 2 authoritative intent for `roomId` (§3.2.1). While the
   * room is still `waiting`, authoritative intents don't apply yet: a `loadScene`
   * gets the same `room_not_started` rejection a direct `requestSwitch` would
   * (they funnel to the same gate), and other mutations (`worldSet`/`spawn`/
   * `despawn`) are simply dropped — nothing has started to mutate. Once `active`,
   * this delegates to the single-room logic's full arbitration.
   */
  handleIntent(roomId: string, primitive: ScriptPrimitive, now: number): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    if (entry.phase !== "active") {
      if (primitive.op === "loadScene") {
        return [
          {
            roomId,
            kind: "broadcast",
            message: { type: "switchRejected", scene: primitive.sceneId, reason: "room_not_started" },
          },
        ];
      }
      return [];
    }
    return this.route(roomId, entry.logic.handleIntent(primitive, now));
  }

  /** A player reports ready for `scene` in `roomId`; delegates to the room's logic. */
  handleReady(roomId: string, playerId: string, scene: string): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    return this.route(roomId, entry.logic.handleReady(playerId, scene));
  }

  /** A player reports they CANNOT prepare `scene` in `roomId` (early abort). */
  handleCannotPrepare(roomId: string, playerId: string, scene: string): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    return this.route(roomId, entry.logic.handleCannotPrepare(playerId, scene));
  }

  /**
   * A player reports a new pose in `roomId` (FR-X4 玩家位置即時同步); delegates to
   * the room's logic, which applies it authoritatively and re-broadcasts
   * `playerMoved` to that room's members only (the `roomId` tag scopes it, so a
   * pose in room A can never leak into room B). Deliberately NOT phase-gated:
   * position is presence-level, so players see each other moving in the `waiting`
   * lobby just as in an `active` scene — unlike a scene switch, a move mutates no
   * shared scene state. No-op `[]` for an unknown room, or for a `move` racing
   * ahead of (or after) the mover's presence (the update-only `movePlayer`).
   */
  handleMove(roomId: string, playerId: string, position: Vec3): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    return this.route(roomId, entry.logic.handleMove(playerId, position));
  }

  /**
   * A player disconnects from `roomId`. We drop their presence in the room's
   * logic (which also stops them blocking an in-flight switch), reassign the host
   * to another member if the host left (broadcasting the new phase so clients
   * learn who's now in charge), and recycle the room entirely once its last
   * member leaves — so a future join on the same `roomId` starts a fresh,
   * `waiting` room rather than inheriting a stale one.
   */
  handleLeave(roomId: string, playerId: string): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    entry.members.delete(playerId);
    const directives = this.route(roomId, entry.logic.handleLeave(playerId));
    if (entry.members.size === 0) {
      this.rooms.delete(roomId);
      return directives;
    }
    if (entry.host === playerId) {
      entry.host = entry.members.values().next().value ?? null;
      directives.push({ roomId, kind: "broadcast", message: this.phaseMessage(entry) });
    }
    return directives;
  }

  /**
   * An armed deadline fired for `roomId`: abort the switch if the room isn't
   * all-ready. Safe no-op if the room was recycled (everyone left) before the
   * timer fired — there's nothing left to abort.
   */
  handleTimeout(roomId: string, now: number): RoutedDirective[] {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return [];
    return this.route(roomId, entry.logic.handleTimeout(now));
  }

  private ensureRoom(roomId: string): RoomEntry {
    let entry = this.rooms.get(roomId);
    if (entry === undefined) {
      entry = {
        logic: new RoomServerLogic(roomId, this.initialScene, this.switchTimeoutMs, this.gate),
        phase: "waiting",
        host: null,
        members: new Set<string>(),
      };
      this.rooms.set(roomId, entry);
    }
    return entry;
  }

  /** Tag a room's directives with its `roomId` so the transport can scope them. */
  private route(roomId: string, directives: readonly Directive[]): RoutedDirective[] {
    return directives.map((d): RoutedDirective => ({ ...d, roomId }));
  }

  private phaseMessage(entry: RoomEntry): ServerMessage {
    return { type: "roomPhase", phase: entry.phase, host: entry.host };
  }
}
