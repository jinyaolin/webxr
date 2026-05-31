import { WebSocketRoomServer } from "../src/server/websocket-room-server.js";

/**
 * Dev-only launcher for the Phase 0 room server on a fixed port, so the browser
 * page can connect to a stable `ws://localhost:8787`. Production wiring (auth,
 * multiple rooms, real asset delivery) is out of Phase 0 scope; this is just the
 * server brain + `ws` transport already proven by the headless integration test.
 */
const PORT = 8787;

const server = new WebSocketRoomServer({ port: PORT, initialScene: "room-1" });
await server.ready;
console.log(`[room] WebSocketRoomServer listening on ws://localhost:${server.port} (scene: room-1)`);
