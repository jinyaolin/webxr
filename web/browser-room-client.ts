import { RoomClientLogic } from "../src/client/room-client-logic.js";
import type { SceneCatalog } from "../src/client/room-client-logic.js";
import type { XrSceneHost } from "../src/runtime/fake-scene-runtime.js";
import type { Vec3 } from "../src/scene-schema/scene-schema.js";
import type { RuntimeEvent } from "../src/interpreter/interpret.js";
import type { RoomPhase } from "../src/server/room-server-logic.js";

/**
 * Browser counterpart to `WebSocketRoomClient` (the `ws` transport). Same thin
 * job — connect, send the join on open, parse inbound JSON into the pure
 * `RoomClientLogic`, push its outbound messages back out — but over the
 * browser-native `WebSocket` instead of the Node `ws` package, so it can ship in
 * the bundle. All decisions stay in the headless logic; this is just plumbing,
 * exercised by the in-browser smoke test rather than a unit test (same status as
 * the `ws` transport on the server side).
 */
export class BrowserRoomClient {
  private readonly ws: WebSocket;
  private readonly logic: RoomClientLogic;
  private changed: (() => void) | undefined;

  /** Resolves once connected and the join has been sent. */
  readonly ready: Promise<void>;

  constructor(
    url: string,
    roomId: string,
    playerId: string,
    host: XrSceneHost,
    catalog: SceneCatalog,
    position?: Vec3,
  ) {
    this.logic = new RoomClientLogic(playerId, host, catalog);
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener(
        "open",
        () => {
          // The multi-room join carries the `roomId` the socket binds to thereafter.
          // The pure brain only knows playerId/position — it's the in-room client,
          // blind to which room it's in (mirroring how RoomServerLogic is blind to its
          // own roomId), so the transport injects the id on the way out.
          this.send({ ...this.logic.join(position), roomId });
          resolve();
        },
        { once: true },
      );
      this.ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      for (const out of this.logic.receive(parsed)) this.send(out);
      this.changed?.();
    });
  }

  /** Called after each applied server message — lets the page refresh its HUD. */
  set onUpdate(callback: () => void) {
    this.changed = callback;
  }

  /** Raise a local interaction; any authoritative intent is sent to the server. */
  interact(event: RuntimeEvent): void {
    for (const out of this.logic.interact(event)) this.send(out);
    this.changed?.();
  }

  /**
   * Report the local player's new pose to the server (FR-X4 玩家位置即時同步). The
   * page throttles this (sampling its camera a few times a second, not per-frame —
   * spec §3.2 keeps high-frequency sync off the WS path), and the server
   * re-broadcasts it to the room as `playerMoved` for remote-avatar rendering.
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

  /** The room's lobby phase (waiting/active), or undefined before the first roomPhase. */
  get roomPhase(): RoomPhase | undefined {
    return this.logic.roomPhase;
  }

  /** The room's host playerId, or null if hostless. */
  get roomHost(): string | null {
    return this.logic.roomHost;
  }

  /**
   * Host action: leave the lobby so the room goes `active` (multi-room). The
   * registry guards it — a non-host, or an already-active room, is a no-op — so
   * pressing this when you're not the host simply does nothing.
   */
  start(): void {
    this.send({ type: "start" });
  }

  close(): void {
    this.ws.close();
  }

  private send(message: unknown): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }
}
