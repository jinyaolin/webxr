import { WebSocketServer, WebSocket } from "ws";
import type { RawData } from "ws";
import type { AddressInfo } from "node:net";
import {
  RoomServerLogic,
  ClientMessageSchema,
} from "./room-server-logic.js";
import type { ClientMessage, Directive, ServerMessage, SceneGate } from "./room-server-logic.js";

/**
 * The thin, un-unit-testable `ws` seam over `RoomServerLogic` (Phase 0 minimal
 * server: server pushes scene switches to HMD clients). It does only socket
 * plumbing — accept connections, parse + validate inbound JSON, map each socket
 * to its player, carry out the logic's `Directive`s, and turn `armTimeout` into
 * a real `setTimeout` — so all decision-making stays in the headless T1 logic.
 *
 * Single room for now (one `RoomServerLogic`); multi-room routing is a later
 * Colyseus/Phase 2 concern. Untrusted bytes are validated against
 * `ClientMessageSchema` before they reach authoritative state.
 */

export interface RoomServerOptions {
  /** TCP port; 0 (default) binds an ephemeral port — read it back via `port`. */
  port?: number;
  roomId?: string;
  initialScene?: string;
  /** Handshake deadline; forwarded to `RoomServerLogic` (tests use a small one). */
  switchTimeoutMs?: number;
  /**
   * Deploy gate the room consults before switching scenes (核可後始可下發). Inject a
   * `PublishRegistry` here to refuse switches to un-approved/invalid scenes;
   * omitted means every scene is allowed (Phase 0 default).
   */
  gate?: SceneGate;
}

export class WebSocketRoomServer {
  private readonly wss: WebSocketServer;
  private readonly logic: RoomServerLogic;
  private readonly socketToPlayer = new Map<WebSocket, string>();
  private readonly playerToSocket = new Map<string, WebSocket>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private boundPort = 0;

  /** Resolves once the server is accepting connections (and `port` is known). */
  readonly ready: Promise<void>;

  constructor(options: RoomServerOptions = {}) {
    const { port = 0, roomId = "room", initialScene = "lobby", switchTimeoutMs, gate } = options;
    this.logic = new RoomServerLogic(roomId, initialScene, switchTimeoutMs, gate);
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

  /** The scene the room is authoritatively on (for observability/tests). */
  get currentScene(): string {
    return this.logic.currentScene;
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    // Drop still-open clients so `wss.close` doesn't wait on them indefinitely.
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
    const result = ClientMessageSchema.safeParse(parsed);
    if (!result.success) {
      this.dispatch(socket, { type: "error", message: "invalid message" });
      return;
    }
    this.route(socket, result.data);
  }

  private route(socket: WebSocket, msg: ClientMessage): void {
    switch (msg.type) {
      case "join": {
        // One socket = one identity for its lifetime. Reject a second join on an
        // already-bound socket: silently rebinding it to a different playerId would
        // leave the old playerId a ghost in the room (broadcasts iterate
        // `playerToSocket.values()`, so this socket would receive each one twice,
        // and onClose only tears down the latest id — the ghost never leaves). A
        // genuine reconnect arrives on a FRESH socket (no mapping yet), so this
        // never blocks it — only a malformed double-join on one live socket.
        if (this.socketToPlayer.has(socket)) {
          this.dispatch(socket, { type: "error", message: "already joined" });
          return;
        }
        // Reconnect / duplicate for the same playerId: a previous socket may
        // still be mapped (its `close` not yet fired, or a genuine reconnect on a
        // fresh socket). Evict that stale socket BEFORE installing the new one so
        // (a) it stops receiving broadcasts and (b) its later `close` can't tear
        // down this new connection. We clear its socket→player entry first, so the
        // terminate-triggered `onClose` sees no player and is a no-op — the player
        // is moving sockets, not leaving, so the session keeps its presence/state.
        const stale = this.playerToSocket.get(msg.playerId);
        if (stale !== undefined && stale !== socket) {
          this.socketToPlayer.delete(stale);
          stale.terminate();
        }
        this.socketToPlayer.set(socket, msg.playerId);
        this.playerToSocket.set(msg.playerId, socket);
        this.apply(this.logic.handleJoin(msg.playerId, msg.position));
        return;
      }
      case "ready": {
        const playerId = this.socketToPlayer.get(socket);
        if (playerId === undefined) {
          this.dispatch(socket, { type: "error", message: "join before ready" });
          return;
        }
        this.apply(this.logic.handleReady(playerId, msg.scene));
        return;
      }
      case "cannotPrepare": {
        const playerId = this.socketToPlayer.get(socket);
        if (playerId === undefined) {
          this.dispatch(socket, { type: "error", message: "join before cannotPrepare" });
          return;
        }
        this.apply(this.logic.handleCannotPrepare(playerId, msg.scene));
        return;
      }
      case "requestSwitch": {
        const playerId = this.socketToPlayer.get(socket);
        if (playerId === undefined) {
          this.dispatch(socket, { type: "error", message: "join before requestSwitch" });
          return;
        }
        this.apply(this.logic.handleRequestSwitch(msg.toScene, Date.now()));
        return;
      }
      case "intent": {
        const playerId = this.socketToPlayer.get(socket);
        if (playerId === undefined) {
          this.dispatch(socket, { type: "error", message: "join before intent" });
          return;
        }
        this.apply(this.logic.handleIntent(msg.primitive, Date.now()));
        return;
      }
      case "move": {
        const playerId = this.socketToPlayer.get(socket);
        if (playerId === undefined) {
          this.dispatch(socket, { type: "error", message: "join before move" });
          return;
        }
        this.apply(this.logic.handleMove(playerId, msg.position));
        return;
      }
    }
  }

  private onClose(socket: WebSocket): void {
    const playerId = this.socketToPlayer.get(socket);
    if (playerId === undefined) return;
    this.socketToPlayer.delete(socket);
    // Only tear the player out of the session if THIS socket is still their
    // current one. If a newer socket already replaced it (reconnect), this is a
    // stale close — drop just this socket's bookkeeping and leave the live
    // connection and the player's session presence intact.
    if (this.playerToSocket.get(playerId) !== socket) return;
    this.playerToSocket.delete(playerId);
    this.apply(this.logic.handleLeave(playerId));
  }

  private apply(directives: readonly Directive[]): void {
    for (const directive of directives) {
      switch (directive.kind) {
        case "send": {
          const target = this.playerToSocket.get(directive.to);
          if (target !== undefined) this.dispatch(target, directive.message);
          break;
        }
        case "broadcast":
          // Deliver only to sockets that have joined as players — the logic
          // layer's room membership — not every open socket. A connection that
          // hasn't sent `join` (or a stale one being torn down) is not a room
          // member and must not see prepare/commit/worldSet/spawn traffic. (Under
          // one room this is mostly cosmetic, but it stops cross-room leakage the
          // moment Phase 2 multi-room routing lands.)
          for (const socket of this.playerToSocket.values()) this.dispatch(socket, directive.message);
          break;
        case "armTimeout":
          this.arm(directive.deadline);
          break;
      }
    }
  }

  private arm(deadline: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.apply(this.logic.handleTimeout(Date.now()));
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
    this.timers.add(timer);
  }

  private dispatch(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}
