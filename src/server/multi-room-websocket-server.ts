import { WebSocketServer, WebSocket } from "ws";
import type { RawData } from "ws";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { Vec3Schema } from "../scene-schema/scene-schema.js";
import { ScriptPrimitiveSchema } from "../script-primitives/script-primitives.js";
import { RoomRegistry } from "../room-registry/room-registry.js";
import type { RoomRegistryOptions, RoutedDirective } from "../room-registry/room-registry.js";
import type { ServerMessage, SceneGate, RoomPhase } from "./room-server-logic.js";

/**
 * The thin, un-unit-testable `ws` seam over the multi-room `RoomRegistry`
 * (Phase 2: many rooms, lobby/waiting phase) — the multi-room successor to the
 * single-room `WebSocketRoomServer`. It does only socket plumbing: accept
 * connections, parse + validate inbound JSON, map each socket to its
 * `{playerId, roomId}`, carry out the registry's `RoutedDirective`s, and turn
 * `armTimeout` into a real `setTimeout` — so all decision-making (routing,
 * lobby phase, host model, room lifecycle) stays in the headless T1 brain.
 *
 * The single-room server held ONE `RoomServerLogic` and global socket maps; here
 * every directive is tagged with its `roomId`, so a `broadcast` is scoped to the
 * sockets of *that room's* members and cross-room leakage is structurally
 * impossible (the gap the single-room broadcast comment warned about). Untrusted
 * bytes are validated against `MultiRoomClientMessageSchema` before they reach
 * authoritative state (必守原則: 未驗證內容不得上線).
 */

/**
 * Inbound, UNTRUSTED client → server messages for the multi-room protocol.
 * Mirrors the single-room `ClientMessageSchema` but (a) `join` carries the
 * `roomId` the socket binds to thereafter, and (b) adds `start` (the host leaves
 * the lobby). Every other message is routed by the socket's stored binding, so
 * they don't repeat the `roomId`.
 */
export const MultiRoomClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("join"),
    roomId: z.string().min(1),
    playerId: z.string().min(1),
    position: Vec3Schema.optional(),
  }),
  // The host moves their room from `waiting` to `active` (only the host, only
  // from `waiting`, has effect — guarded inside the registry).
  z.object({ type: z.literal("start") }),
  z.object({ type: z.literal("ready"), scene: z.string().min(1) }),
  z.object({ type: z.literal("cannotPrepare"), scene: z.string().min(1) }),
  z.object({ type: z.literal("requestSwitch"), toScene: z.string().min(1) }),
  z.object({ type: z.literal("intent"), primitive: ScriptPrimitiveSchema }),
]);

export type MultiRoomClientMessage = z.infer<typeof MultiRoomClientMessageSchema>;

export interface MultiRoomServerOptions {
  /** TCP port; 0 (default) binds an ephemeral port — read it back via `port`. */
  port?: number;
  /** Initial scene every freshly-created room starts on (its lobby). */
  initialScene?: string;
  /** Handshake deadline forwarded to each room (tests use a small one). */
  switchTimeoutMs?: number;
  /** Deploy gate forwarded to every room (核可後始可下發); omitted permits every scene. */
  gate?: SceneGate;
}

/** Which room a socket belongs to, and as whom — set on `join`. */
interface SocketBinding {
  readonly playerId: string;
  readonly roomId: string;
}

export class MultiRoomWebSocketServer {
  private readonly wss: WebSocketServer;
  private readonly registry: RoomRegistry;
  /** Each connected, joined socket's `{playerId, roomId}` binding. */
  private readonly socketToBinding = new Map<WebSocket, SocketBinding>();
  /** Per-room `playerId → socket` maps, so a broadcast scopes to that room only. */
  private readonly rooms = new Map<string, Map<string, WebSocket>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private boundPort = 0;

  /** Resolves once the server is accepting connections (and `port` is known). */
  readonly ready: Promise<void>;

  constructor(options: MultiRoomServerOptions = {}) {
    const { port = 0, initialScene, switchTimeoutMs, gate } = options;
    // Build the registry options conditionally — `exactOptionalPropertyTypes`
    // forbids assigning `undefined` to an optional property.
    const registryOptions: RoomRegistryOptions = {};
    if (initialScene !== undefined) registryOptions.initialScene = initialScene;
    if (switchTimeoutMs !== undefined) registryOptions.switchTimeoutMs = switchTimeoutMs;
    if (gate !== undefined) registryOptions.gate = gate;
    this.registry = new RoomRegistry(registryOptions);
    this.wss = new WebSocketServer({ port });
    this.ready = new Promise((resolve) => {
      this.wss.once("listening", () => {
        this.boundPort = (this.wss.address() as AddressInfo).port;
        resolve();
      });
    });
    this.wss.on("connection", (socket) => this.onConnection(socket));
  }

  get port(): number {
    return this.boundPort;
  }

  /** Number of live rooms (recycled when empty, so this drops back to 0). */
  get roomCount(): number {
    return this.registry.roomCount;
  }

  /** A room's lobby phase, or `undefined` if no such room (for observability/tests). */
  phaseOf(roomId: string): RoomPhase | undefined {
    return this.registry.phaseOf(roomId);
  }

  /** A room's host playerId (`null` if hostless), or `undefined` if no such room. */
  hostOf(roomId: string): string | null | undefined {
    return this.registry.hostOf(roomId);
  }

  /** The scene a room is authoritatively on, or `undefined` if no such room. */
  currentSceneOf(roomId: string): string | undefined {
    return this.registry.currentSceneOf(roomId);
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const socket of this.wss.clients) socket.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private onConnection(socket: WebSocket): void {
    socket.on("message", (data) => this.onMessage(socket, data));
    socket.on("close", () => this.onClose(socket));
  }

  private onMessage(socket: WebSocket, data: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      this.dispatch(socket, { type: "error", message: "invalid JSON" });
      return;
    }
    const result = MultiRoomClientMessageSchema.safeParse(parsed);
    if (!result.success) {
      this.dispatch(socket, { type: "error", message: "invalid message" });
      return;
    }
    this.route(socket, result.data);
  }

  private route(socket: WebSocket, msg: MultiRoomClientMessage): void {
    switch (msg.type) {
      case "join": {
        const roomMap = this.rooms.get(msg.roomId) ?? new Map<string, WebSocket>();
        this.rooms.set(msg.roomId, roomMap);
        // Reconnect / duplicate for the same playerId in this room: evict the
        // stale socket BEFORE installing the new one. Clearing its binding first
        // makes its terminate-triggered `onClose` a no-op (the player is moving
        // sockets, not leaving), so the registry keeps their presence/state.
        const stale = roomMap.get(msg.playerId);
        if (stale !== undefined && stale !== socket) {
          this.socketToBinding.delete(stale);
          stale.terminate();
        }
        this.socketToBinding.set(socket, { playerId: msg.playerId, roomId: msg.roomId });
        roomMap.set(msg.playerId, socket);
        this.apply(this.registry.handleJoin(msg.roomId, msg.playerId, msg.position));
        return;
      }
      case "start": {
        const binding = this.requireBinding(socket, "start");
        if (binding === undefined) return;
        this.apply(this.registry.handleStart(binding.roomId, binding.playerId));
        return;
      }
      case "ready": {
        const binding = this.requireBinding(socket, "ready");
        if (binding === undefined) return;
        this.apply(this.registry.handleReady(binding.roomId, binding.playerId, msg.scene));
        return;
      }
      case "cannotPrepare": {
        const binding = this.requireBinding(socket, "cannotPrepare");
        if (binding === undefined) return;
        this.apply(this.registry.handleCannotPrepare(binding.roomId, binding.playerId, msg.scene));
        return;
      }
      case "requestSwitch": {
        const binding = this.requireBinding(socket, "requestSwitch");
        if (binding === undefined) return;
        this.apply(this.registry.handleRequestSwitch(binding.roomId, msg.toScene, Date.now()));
        return;
      }
      case "intent": {
        const binding = this.requireBinding(socket, "intent");
        if (binding === undefined) return;
        this.apply(this.registry.handleIntent(binding.roomId, msg.primitive, Date.now()));
        return;
      }
    }
  }

  /** Return the socket's binding, or send a "join before X" error and return undefined. */
  private requireBinding(socket: WebSocket, action: string): SocketBinding | undefined {
    const binding = this.socketToBinding.get(socket);
    if (binding === undefined) {
      this.dispatch(socket, { type: "error", message: `join before ${action}` });
      return undefined;
    }
    return binding;
  }

  private onClose(socket: WebSocket): void {
    const binding = this.socketToBinding.get(socket);
    if (binding === undefined) return;
    this.socketToBinding.delete(socket);
    const roomMap = this.rooms.get(binding.roomId);
    if (roomMap === undefined) return;
    // Only tear the player out of the session if THIS socket is still their
    // current one. If a newer socket already replaced it (reconnect), this is a
    // stale close — drop just this socket and leave the live connection and the
    // player's session presence intact.
    if (roomMap.get(binding.playerId) !== socket) return;
    roomMap.delete(binding.playerId);
    this.apply(this.registry.handleLeave(binding.roomId, binding.playerId));
    if (roomMap.size === 0) this.rooms.delete(binding.roomId);
  }

  private apply(directives: readonly RoutedDirective[]): void {
    for (const directive of directives) {
      const roomMap = this.rooms.get(directive.roomId);
      switch (directive.kind) {
        case "send": {
          const target = roomMap?.get(directive.to);
          if (target !== undefined) this.dispatch(target, directive.message);
          break;
        }
        case "broadcast":
          // Scope strictly to the directive's room — never every open socket. A
          // member of another room is not part of this broadcast, so cross-room
          // prepare/commit/worldSet/spawn leakage is structurally impossible.
          if (roomMap !== undefined) {
            for (const socket of roomMap.values()) this.dispatch(socket, directive.message);
          }
          break;
        case "armTimeout":
          this.arm(directive.roomId, directive.deadline);
          break;
      }
    }
  }

  private arm(roomId: string, deadline: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.apply(this.registry.handleTimeout(roomId, Date.now()));
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
    this.timers.add(timer);
  }

  private dispatch(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}
