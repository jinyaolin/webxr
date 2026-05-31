import { WebSocketServer, WebSocket } from "ws";
import type { RawData } from "ws";
import type { AddressInfo } from "node:net";
import {
  RoomServerLogic,
  ClientMessageSchema,
} from "./room-server-logic.js";
import type { ClientMessage, Directive, ServerMessage } from "./room-server-logic.js";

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
    const { port = 0, roomId = "room", initialScene = "lobby", switchTimeoutMs } = options;
    this.logic = new RoomServerLogic(roomId, initialScene, switchTimeoutMs);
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
    }
  }

  private onClose(socket: WebSocket): void {
    const playerId = this.socketToPlayer.get(socket);
    if (playerId === undefined) return;
    this.socketToPlayer.delete(socket);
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
          for (const socket of this.wss.clients) this.dispatch(socket, directive.message);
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
