import { MultiRoomWebSocketServer } from "../src/server/multi-room-websocket-server.js";
import { createPinoLogger } from "../src/observability/pino-logger.js";

/**
 * Dev-only launcher for the Phase 2 multi-room room server on a fixed port, so the
 * browser page can connect to a stable `ws://localhost:8787`. Each room is
 * lazy-created on a player's first `join` — it starts in its `waiting` lobby on
 * `initialScene`, and the host presses Start to move it `active` (only then do
 * scene switches run). Production wiring (auth, real asset delivery, Colyseus) is
 * out of scope; this is the pure `RoomRegistry` brain + multi-room `ws` transport
 * already proven by the headless integration tests.
 *
 * This entrypoint is also where the pino sink gets wired into the transport's
 * `logger` seam (Phase 2「基礎可觀測性（結構化日誌）」): structured NDJSON for
 * join / refuse / reconnect / leave / malformed-input / scene-sync lifecycle. The
 * pure `RoomRegistry` brain never sees it — observability stays at the boundary.
 * `debug` shows the high-volume authoritative mutations (worldSet/spawn/despawn);
 * default `info` keeps them quiet.
 */
const PORT = 8787;

const server = new MultiRoomWebSocketServer({
  port: PORT,
  initialScene: "room-1",
  logger: createPinoLogger({ level: "debug" }),
});
await server.ready;
console.log(
  `[room] MultiRoomWebSocketServer listening on ws://localhost:${server.port} (lobby scene: room-1)`,
);
