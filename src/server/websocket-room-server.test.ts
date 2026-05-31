import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import { WebSocketRoomServer } from "./websocket-room-server.js";

/**
 * Integration tests over REAL `ws` sockets on an ephemeral port (test pyramid
 * tier between T1 and the full XR stack): they prove the thin transport wires
 * the headless `RoomServerLogic` to live clients — the actual "server pushes a
 * scene switch to connected clients" path the Phase 0 critical line requires.
 */

/** A test client that buffers inbound messages so none are missed between awaits. */
class TestClient {
  private readonly queue: unknown[] = [];
  private readonly waiters: ((m: unknown) => void)[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
  }

  static connect(port: number): Promise<TestClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    return new Promise((resolve, reject) => {
      ws.once("open", () => resolve(new TestClient(ws)));
      ws.once("error", reject);
    });
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Send bytes verbatim, bypassing JSON encoding (to test malformed input). */
  sendRaw(text: string): void {
    this.ws.send(text);
  }

  next(): Promise<any> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    this.ws.close();
  }
}

describe("WebSocketRoomServer", () => {
  let server: WebSocketRoomServer;
  afterEach(() => server.close());

  async function start(switchTimeoutMs?: number): Promise<number> {
    server = new WebSocketRoomServer(
      switchTimeoutMs === undefined
        ? { initialScene: "lobby" }
        : { initialScene: "lobby", switchTimeoutMs },
    );
    await server.ready;
    return server.port;
  }

  it("welcomes a joining player with the current scene snapshot", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "join", playerId: "p1" });
    const welcome = await client.next();

    expect(welcome).toMatchObject({
      type: "welcome",
      snapshot: { currentScene: "lobby", players: [{ id: "p1", position: [0, 0, 0] }] },
    });
  });

  it("pushes prepare then commit to every client through the handshake", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);

    c1.send({ type: "join", playerId: "p1" });
    c2.send({ type: "join", playerId: "p2" });
    await c1.next(); // welcome
    await c2.next(); // welcome

    c1.send({ type: "requestSwitch", toScene: "room-2" });
    expect(await c1.next()).toMatchObject({ type: "prepareScene", scene: "room-2" });
    expect(await c2.next()).toMatchObject({ type: "prepareScene", scene: "room-2" });

    c1.send({ type: "ready", scene: "room-2" });
    c2.send({ type: "ready", scene: "room-2" });
    expect(await c1.next()).toMatchObject({ type: "commitScene", scene: "room-2" });
    expect(await c2.next()).toMatchObject({ type: "commitScene", scene: "room-2" });
    expect(server.currentScene).toBe("room-2");
  });

  it("aborts the switch when a player never gets ready before the deadline", async () => {
    const port = await start(40); // 40ms handshake window
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);

    c1.send({ type: "join", playerId: "p1" });
    c2.send({ type: "join", playerId: "p2" });
    await c1.next();
    await c2.next();

    c1.send({ type: "requestSwitch", toScene: "room-2" });
    await c1.next(); // prepareScene
    await c2.next(); // prepareScene
    // Nobody readies; the armed timeout fires and aborts.
    expect(await c1.next()).toMatchObject({ type: "abortSwitch", scene: "room-2", reason: "timeout" });
    expect(await c2.next()).toMatchObject({ type: "abortSwitch", scene: "room-2", reason: "timeout" });
    expect(server.currentScene).toBe("lobby");
  });

  it("lets a disconnecting straggler unblock the switch for the rest", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);

    c1.send({ type: "join", playerId: "p1" });
    c2.send({ type: "join", playerId: "p2" });
    await c1.next();
    await c2.next();

    c1.send({ type: "requestSwitch", toScene: "room-2" });
    await c1.next(); // prepareScene
    await c2.next(); // prepareScene

    c1.send({ type: "ready", scene: "room-2" });
    c2.close(); // p2 drops without readying

    expect(await c1.next()).toMatchObject({ type: "commitScene", scene: "room-2" });
  });

  it("serves a late joiner the post-switch scene", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    c1.send({ type: "join", playerId: "p1" });
    await c1.next(); // welcome

    c1.send({ type: "requestSwitch", toScene: "room-2" });
    await c1.next(); // prepareScene
    c1.send({ type: "ready", scene: "room-2" });
    await c1.next(); // commitScene

    const late = await TestClient.connect(port);
    late.send({ type: "join", playerId: "late" });
    expect(await late.next()).toMatchObject({
      type: "welcome",
      snapshot: { currentScene: "room-2" },
    });
  });

  it("rejects malformed and unknown messages without dropping the connection", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.sendRaw("{ not valid json");
    expect(await client.next()).toMatchObject({ type: "error", message: "invalid JSON" });

    client.send({ type: "bogus" });
    expect(await client.next()).toMatchObject({ type: "error", message: "invalid message" });

    // The socket still works after errors.
    client.send({ type: "join", playerId: "p1" });
    expect(await client.next()).toMatchObject({ type: "welcome" });
  });

  it("rejects ready/requestSwitch from a client that has not joined", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "ready", scene: "room-2" });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before ready" });

    client.send({ type: "requestSwitch", toScene: "room-2" });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before requestSwitch" });
  });

  it("arbitrates a worldSet intent and broadcasts it to every client", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);

    c1.send({ type: "join", playerId: "p1" });
    c2.send({ type: "join", playerId: "p2" });
    await c1.next(); // welcome
    await c2.next(); // welcome

    c1.send({ type: "intent", primitive: { op: "worldSet", key: "score", value: 42 } });
    expect(await c1.next()).toMatchObject({ type: "worldSet", key: "score", value: 42 });
    expect(await c2.next()).toMatchObject({ type: "worldSet", key: "score", value: 42 });

    // A late joiner sees the arbitrated value in their welcome snapshot.
    const late = await TestClient.connect(port);
    late.send({ type: "join", playerId: "late" });
    expect(await late.next()).toMatchObject({
      type: "welcome",
      snapshot: { world: { score: 42 } },
    });
  });

  it("rejects an intent from a client that has not joined", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "intent", primitive: { op: "worldSet", key: "score", value: 1 } });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before intent" });
  });
});
