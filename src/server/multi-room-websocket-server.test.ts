import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import { MultiRoomWebSocketServer } from "./multi-room-websocket-server.js";

/**
 * Integration tests over REAL `ws` sockets on an ephemeral port (the tier between
 * the headless T1 `RoomRegistry` brain and the full XR stack): they prove the
 * thin multi-room transport wires the registry to live clients — many rooms, the
 * waiting→active lobby, the host model, and (critically) that a broadcast is
 * scoped to one room so cross-room traffic can never leak.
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

describe("MultiRoomWebSocketServer", () => {
  let server: MultiRoomWebSocketServer;
  afterEach(() => server.close());

  async function start(switchTimeoutMs?: number): Promise<number> {
    server = new MultiRoomWebSocketServer(
      switchTimeoutMs === undefined
        ? { initialScene: "lobby" }
        : { initialScene: "lobby", switchTimeoutMs },
    );
    await server.ready;
    return server.port;
  }

  /** Join `roomId` as `playerId` and consume the welcome + waiting roomPhase. */
  async function join(client: TestClient, roomId: string, playerId: string): Promise<void> {
    client.send({ type: "join", roomId, playerId });
    await client.next(); // welcome
    await client.next(); // roomPhase (waiting)
  }

  async function waitFor(pred: () => boolean, ms = 1000): Promise<void> {
    const begin = Date.now();
    while (!pred()) {
      if (Date.now() - begin > ms) throw new Error("waitFor timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  it("welcomes a joiner with a snapshot then a waiting roomPhase naming the host", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "join", roomId: "A", playerId: "p1" });
    expect(await client.next()).toMatchObject({
      type: "welcome",
      snapshot: { currentScene: "lobby", players: [{ id: "p1" }] },
    });
    expect(await client.next()).toMatchObject({
      type: "roomPhase",
      phase: "waiting",
      host: "p1",
    });
    expect(server.phaseOf("A")).toBe("waiting");
    expect(server.hostOf("A")).toBe("p1");
  });

  it("refuses a scene switch while the room is still waiting in its lobby", async () => {
    const port = await start();
    const client = await TestClient.connect(port);
    await join(client, "A", "p1");

    client.send({ type: "requestSwitch", toScene: "room-2" });
    expect(await client.next()).toMatchObject({
      type: "switchRejected",
      scene: "room-2",
      reason: "room_not_started",
    });
    expect(server.currentSceneOf("A")).toBe("lobby");
  });

  it("starts the room on host start, then commits a switch through the handshake", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);
    await join(c1, "A", "p1"); // p1 is host
    await join(c2, "A", "p2");

    c1.send({ type: "start" });
    expect(await c1.next()).toMatchObject({ type: "roomPhase", phase: "active", host: "p1" });
    expect(await c2.next()).toMatchObject({ type: "roomPhase", phase: "active", host: "p1" });
    expect(server.phaseOf("A")).toBe("active");

    c1.send({ type: "requestSwitch", toScene: "room-2" });
    expect(await c1.next()).toMatchObject({ type: "prepareScene", scene: "room-2" });
    expect(await c2.next()).toMatchObject({ type: "prepareScene", scene: "room-2" });

    c1.send({ type: "ready", scene: "room-2" });
    c2.send({ type: "ready", scene: "room-2" });
    expect(await c1.next()).toMatchObject({ type: "commitScene", scene: "room-2" });
    expect(await c2.next()).toMatchObject({ type: "commitScene", scene: "room-2" });
    expect(server.currentSceneOf("A")).toBe("room-2");
  });

  it("aborts the switch when nobody readies before the per-room deadline fires", async () => {
    const port = await start(40); // 40ms handshake window
    const c1 = await TestClient.connect(port);
    await join(c1, "A", "p1");

    c1.send({ type: "start" });
    await c1.next(); // roomPhase active
    c1.send({ type: "requestSwitch", toScene: "room-2" });
    await c1.next(); // prepareScene
    // Nobody readies; the armed per-room timeout fires and aborts.
    expect(await c1.next()).toMatchObject({ type: "abortSwitch", scene: "room-2", reason: "timeout" });
    expect(server.currentSceneOf("A")).toBe("lobby");
  });

  it("broadcasts a worldSet intent to same-room members only", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);
    await join(c1, "A", "p1");
    await join(c2, "A", "p2");

    c1.send({ type: "start" });
    await c1.next(); // roomPhase active
    await c2.next(); // roomPhase active

    c1.send({ type: "intent", primitive: { op: "worldSet", key: "score", value: 7 } });
    expect(await c1.next()).toMatchObject({ type: "worldSet", key: "score", value: 7 });
    expect(await c2.next()).toMatchObject({ type: "worldSet", key: "score", value: 7 });
  });

  it("keeps room A's broadcasts from ever reaching room B", async () => {
    const port = await start();
    const a = await TestClient.connect(port);
    const b = await TestClient.connect(port);
    await join(a, "A", "pa");
    await join(b, "B", "pb");

    a.send({ type: "start" });
    await a.next(); // roomPhase active (A)
    b.send({ type: "start" });
    await b.next(); // roomPhase active (B)

    // Room A mutates its world; await A's own receipt so the server has surely
    // dispatched to every room-A member before we probe room B.
    a.send({ type: "intent", primitive: { op: "worldSet", key: "a", value: 1 } });
    expect(await a.next()).toMatchObject({ type: "worldSet", key: "a", value: 1 });

    // If A's worldSet had leaked into room B, FIFO delivery means B would see
    // key "a" BEFORE its own key "b". B seeing "b" first proves no leak.
    b.send({ type: "intent", primitive: { op: "worldSet", key: "b", value: 2 } });
    expect(await b.next()).toMatchObject({ type: "worldSet", key: "b", value: 2 });
  });

  it("keeps a reconnected player when their stale socket later closes", async () => {
    const port = await start();
    const first = await TestClient.connect(port);
    await join(first, "A", "p1");
    first.send({ type: "start" });
    await first.next(); // roomPhase active

    // Same playerId reconnects on a fresh socket (a network blip). The server
    // adopts the new socket, evicts the old, re-syncs p1 with a fresh welcome.
    const second = await TestClient.connect(port);
    second.send({ type: "join", roomId: "A", playerId: "p1" });
    expect(await second.next()).toMatchObject({ type: "welcome", snapshot: { currentScene: "lobby" } });
    await second.next(); // roomPhase (active)

    // The stale socket's FIN lands — it must be a no-op, not evict p1.
    first.close();
    second.send({ type: "intent", primitive: { op: "worldSet", key: "k", value: 1 } });
    expect(await second.next()).toMatchObject({ type: "worldSet", key: "k", value: 1 });

    // A late joiner sees p1 present exactly once.
    const late = await TestClient.connect(port);
    late.send({ type: "join", roomId: "A", playerId: "late" });
    const welcome = await late.next();
    const ids = welcome.snapshot.players.map((p: { id: string }) => p.id).sort();
    expect(ids).toEqual(["late", "p1"]);
  });

  it("reassigns the host to a remaining member when the host leaves", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);
    await join(c1, "A", "p1"); // host
    await join(c2, "A", "p2");

    c1.close(); // host leaves
    expect(await c2.next()).toMatchObject({ type: "roomPhase", phase: "waiting", host: "p2" });
    await waitFor(() => server.hostOf("A") === "p2");
  });

  it("recycles an empty room, so a re-join starts a fresh waiting room", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    await join(c1, "A", "p1");
    c1.send({ type: "start" });
    await c1.next(); // roomPhase active
    expect(server.roomCount).toBe(1);

    c1.close(); // last member leaves
    await waitFor(() => server.roomCount === 0);

    const c2 = await TestClient.connect(port);
    c2.send({ type: "join", roomId: "A", playerId: "p2" });
    await c2.next(); // welcome
    expect(await c2.next()).toMatchObject({ type: "roomPhase", phase: "waiting", host: "p2" });
    expect(server.phaseOf("A")).toBe("waiting"); // fresh room, not the stale active one
  });

  it("rejects start/ready/requestSwitch/intent before the socket has joined", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "start" });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before start" });
    client.send({ type: "ready", scene: "room-2" });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before ready" });
    client.send({ type: "requestSwitch", toScene: "room-2" });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before requestSwitch" });
    client.send({ type: "intent", primitive: { op: "worldSet", key: "k", value: 1 } });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before intent" });
  });

  it("rejects malformed and unknown messages without dropping the connection", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.sendRaw("{ not valid json");
    expect(await client.next()).toMatchObject({ type: "error", message: "invalid JSON" });

    client.send({ type: "bogus" });
    expect(await client.next()).toMatchObject({ type: "error", message: "invalid message" });

    // A join missing its roomId is also rejected by the schema.
    client.send({ type: "join", playerId: "p1" });
    expect(await client.next()).toMatchObject({ type: "error", message: "invalid message" });

    // The socket still works after errors.
    client.send({ type: "join", roomId: "A", playerId: "p1" });
    expect(await client.next()).toMatchObject({ type: "welcome" });
  });

  it("folds a mid-handshake latecomer into the in-flight switch", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);
    await join(c1, "A", "p1"); // host
    await join(c2, "A", "p2");

    c1.send({ type: "start" });
    await c1.next(); // roomPhase active
    await c2.next(); // roomPhase active

    c1.send({ type: "requestSwitch", toScene: "room-2" });
    await c1.next(); // prepareScene
    await c2.next(); // prepareScene

    // p3 arrives while the switch is in flight: welcome, a folded-in prepareScene,
    // then the active roomPhase.
    const c3 = await TestClient.connect(port);
    c3.send({ type: "join", roomId: "A", playerId: "p3" });
    expect(await c3.next()).toMatchObject({ type: "welcome" });
    expect(await c3.next()).toMatchObject({ type: "prepareScene", scene: "room-2" });
    expect(await c3.next()).toMatchObject({ type: "roomPhase", phase: "active", host: "p1" });

    // The room now awaits all three; only once p3 readies too does it commit.
    c1.send({ type: "ready", scene: "room-2" });
    c2.send({ type: "ready", scene: "room-2" });
    c3.send({ type: "ready", scene: "room-2" });
    expect(await c3.next()).toMatchObject({ type: "commitScene", scene: "room-2" });
    expect(server.currentSceneOf("A")).toBe("room-2");
  });
});
