import { WebSocket } from "ws";
import { RoomClientLogic } from "./room-client-logic.js";
import type { SceneCatalog } from "./room-client-logic.js";
import type { XrSceneHost } from "../runtime/fake-scene-runtime.js";
import type { Vec3 } from "../scene-schema/scene-schema.js";
import type { RuntimeEvent } from "../interpreter/interpret.js";

/**
 * Thin `ws` seam over `RoomClientLogic` — the client counterpart to
 * `WebSocketRoomServer`. It only does socket plumbing: connect, send the join on
 * open, parse inbound JSON and feed it to the logic, and push the logic's
 * outbound messages back out. All decisions stay in the headless logic, so this
 * layer needs only the real-socket integration test next to it.
 */
export class WebSocketRoomClient {
  private readonly ws: WebSocket;
  private readonly logic: RoomClientLogic;

  /** Resolves once connected and the join has been sent. */
  readonly ready: Promise<void>;

  constructor(
    url: string,
    playerId: string,
    host: XrSceneHost,
    catalog: SceneCatalog,
    position?: Vec3,
  ) {
    this.logic = new RoomClientLogic(playerId, host, catalog);
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.ws.once("open", () => {
        this.send(this.logic.join(position));
        resolve();
      });
      this.ws.once("error", reject);
    });
    this.ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      for (const out of this.logic.receive(parsed)) this.send(out);
    });
  }

  /** Raise a local interaction; any authoritative intent is sent to the server. */
  interact(event: RuntimeEvent): void {
    for (const out of this.logic.interact(event)) this.send(out);
  }

  /**
   * Report the local player's new pose to the server (FR-X4). The caller throttles
   * this (a few/sec, not per-frame); the server re-broadcasts it as `playerMoved`.
   */
  move(position: Vec3): void {
    this.send(this.logic.move(position));
  }

  /** Live poses of the other players in the room (FR-X4), for remote-avatar rendering. */
  get remotePlayers(): ReadonlyMap<string, Vec3> {
    return this.logic.remotePlayers;
  }

  get currentSceneId(): string | undefined {
    return this.logic.currentSceneId;
  }

  get missingScenes(): readonly string[] {
    return this.logic.missingScenes;
  }

  close(): void {
    this.ws.close();
  }

  private send(message: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }
}
