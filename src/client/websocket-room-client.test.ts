import { describe, it, expect, afterEach } from "vitest";
import { WebSocketRoomServer } from "../server/websocket-room-server.js";
import { WebSocketRoomClient } from "./websocket-room-client.js";
import { FakeSceneRuntime } from "../runtime/fake-scene-runtime.js";
import { BabylonSceneRuntime } from "../runtime/babylon-scene-runtime.js";
import type { SceneCatalog } from "./room-client-logic.js";
import type { Scene } from "../scene-schema/scene-schema.js";

/**
 * Full-stack Phase 0 proof over REAL sockets: a `WebSocketRoomServer` and two
 * `WebSocketRoomClient`s wired to real scene hosts, exercising the actual
 * critical path — a player interaction raises an authoritative scene-switch
 * intent, the server runs the all-ready handshake, and EVERY client commits the
 * new scene together. One case swaps the in-memory host for the real Babylon
 * `NullEngine` adapter to show the seam is engine-agnostic end to end.
 */

const roomOne: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [
    {
      id: "door",
      model: "door.glb",
      transform: { position: [0, 1, -2] },
      triggers: [{ on: "select", actions: [{ type: "loadScene", sceneId: "room-2" }] }],
    },
  ],
};
const roomTwo: Scene = {
  version: 1,
  sceneId: "room-2",
  entities: [{ id: "box", model: "box.glb", transform: { position: [0, 0, 0] } }],
};
const catalog: SceneCatalog = { "room-1": roomOne, "room-2": roomTwo };

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("WebSocketRoomClient ↔ WebSocketRoomServer (end to end)", () => {
  let server: WebSocketRoomServer;
  const clients: WebSocketRoomClient[] = [];
  const disposables: { dispose(): void }[] = [];

  afterEach(async () => {
    for (const client of clients) client.close();
    clients.length = 0;
    for (const d of disposables) d.dispose();
    disposables.length = 0;
    await server.close();
  });

  async function startServer(switchTimeoutMs?: number): Promise<string> {
    server = new WebSocketRoomServer(
      switchTimeoutMs === undefined
        ? { initialScene: "room-1" }
        : { initialScene: "room-1", switchTimeoutMs },
    );
    await server.ready;
    return `ws://127.0.0.1:${server.port}`;
  }

  function connect(url: string, id: string, host: FakeSceneRuntime, cat = catalog): WebSocketRoomClient {
    const client = new WebSocketRoomClient(url, id, host, cat);
    clients.push(client);
    return client;
  }

  it("switches every client's scene together when one player triggers it", async () => {
    const url = await startServer();
    const hostA = new FakeSceneRuntime();
    const hostB = new FakeSceneRuntime();
    const a = connect(url, "A", hostA);
    const b = connect(url, "B", hostB);
    await a.ready;
    await b.ready;

    // Both clients build the starting scene from their welcome snapshot.
    await waitFor(() => !!hostA.getEntity("door") && !!hostB.getEntity("door"));

    // A looks-and-selects the door, whose trigger loads room-2 (authoritative).
    a.interact({ type: "select", entityId: "door" });

    // The whole room ends up on room-2 — nobody is left on the old scene.
    await waitFor(() => a.currentSceneId === "room-2" && b.currentSceneId === "room-2");
    expect(hostA.getEntity("box")).toBeDefined();
    expect(hostB.getEntity("box")).toBeDefined();
    expect(hostA.getEntity("door")).toBeUndefined();
    expect(hostB.getEntity("door")).toBeUndefined();
  });

  it("aborts the switch EARLY when a client lacks the target scene's assets", async () => {
    // Long deadline on purpose: the abort must come from B's `cannotPrepare`
    // report, NOT from the timeout firing — proving the room doesn't sit blocked
    // for the whole window when a player can't load the scene (the "<1s switch"
    // goal). If this relied on the timeout, a 10s deadline would blow the test's
    // 2s waitFor budget.
    const url = await startServer(10_000);
    const hostA = new FakeSceneRuntime();
    const hostB = new FakeSceneRuntime();
    const a = connect(url, "A", hostA);
    // B only has room-1 — it can't build room-2, so it reports cannotPrepare.
    const b = connect(url, "B", hostB, { "room-1": roomOne });
    await a.ready;
    await b.ready;
    await waitFor(() => !!hostA.getEntity("door") && !!hostB.getEntity("door"));

    a.interact({ type: "select", entityId: "door" });

    // B records the asset it lacks and reports cannotPrepare; the room aborts now.
    await waitFor(() => b.missingScenes.includes("room-2"));
    await waitFor(() => server.currentScene === "room-1");
    // Safety property: NO client switched — the group stays together on room-1.
    expect(a.currentSceneId).toBe("room-1");
    expect(b.currentSceneId).toBe("room-1");
    expect(hostA.getEntity("door")).toBeDefined();
  });

  it("drives a real Babylon engine through the same synchronized switch", async () => {
    const url = await startServer();
    const hostA = new BabylonSceneRuntime();
    const hostB = new BabylonSceneRuntime();
    disposables.push(hostA, hostB);
    const a = new WebSocketRoomClient(url, "A", hostA, catalog);
    const b = new WebSocketRoomClient(url, "B", hostB, catalog);
    clients.push(a, b);
    await a.ready;
    await b.ready;
    await waitFor(() => hostA.hasMesh("door") && hostB.hasMesh("door"));

    a.interact({ type: "select", entityId: "door" });

    await waitFor(() => a.currentSceneId === "room-2" && b.currentSceneId === "room-2");
    expect(hostA.hasMesh("box")).toBe(true);
    expect(hostB.hasMesh("box")).toBe(true);
    expect(hostA.hasMesh("door")).toBe(false);
    expect(hostB.hasMesh("door")).toBe(false);
  });
});
