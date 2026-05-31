import { MultiRoomWebSocketServer } from "../src/server/multi-room-websocket-server.js";

/**
 * Dev-only launcher for the Phase 2 multi-room room server on a fixed port, so the
 * browser page can connect to a stable `ws://localhost:8787`. Each room is
 * lazy-created on a player's first `join` — it starts in its `waiting` lobby on
 * `initialScene`, and the host presses Start to move it `active` (only then do
 * scene switches run). Production wiring (auth, real asset delivery, Colyseus) is
 * out of scope; this is the pure `RoomRegistry` brain + multi-room `ws` transport
 * already proven by the headless integration tests.
 */
const PORT = 8787;

const server = new MultiRoomWebSocketServer({ port: PORT, initialScene: "room-1" });
await server.ready;
console.log(
  `[room] MultiRoomWebSocketServer listening on ws://localhost:${server.port} (lobby scene: room-1)`,
);
