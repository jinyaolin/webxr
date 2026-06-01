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

    // Presence-removal first (FR-X4), then the now-unblocked commit.
    expect(await c1.next()).toEqual({ type: "playerLeft", playerId: "p2" });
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

  it("broadcasts a player's move to every client as playerMoved (FR-X4)", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);

    c1.send({ type: "join", playerId: "p1" });
    c2.send({ type: "join", playerId: "p2" });
    await c1.next(); // welcome
    await c2.next(); // welcome

    // The position carries no playerId — the server attributes it from the socket
    // binding — and the authoritative playerMoved goes to everyone, the mover too.
    c1.send({ type: "move", position: [1, 2, 3] });
    expect(await c1.next()).toEqual({ type: "playerMoved", playerId: "p1", position: [1, 2, 3] });
    expect(await c2.next()).toEqual({ type: "playerMoved", playerId: "p1", position: [1, 2, 3] });
  });

  it("rejects a move from a client that has not joined", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "move", position: [1, 2, 3] });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before move" });
  });

  it("broadcasts playerLeft to the rest when a player disconnects (FR-X4)", async () => {
    const port = await start();
    const c1 = await TestClient.connect(port);
    const c2 = await TestClient.connect(port);

    c1.send({ type: "join", playerId: "p1" });
    c2.send({ type: "join", playerId: "p2" });
    await c1.next(); // welcome
    await c2.next(); // welcome

    // p2 drops — the remaining client is told to drop p2's remote avatar. The
    // departing socket is removed from the room map before the broadcast, so the
    // leave reaches only the survivors, never the leaver.
    c2.close();
    expect(await c1.next()).toEqual({ type: "playerLeft", playerId: "p2" });
  });

  it("keeps a reconnected player when their stale socket later closes", async () => {
    const port = await start();
    const first = await TestClient.connect(port);
    first.send({ type: "join", playerId: "p1" });
    await first.next(); // welcome

    // The same playerId reconnects on a fresh socket (a network blip). The server
    // adopts the new socket and evicts the old, re-syncing p1 with another welcome.
    const second = await TestClient.connect(port);
    second.send({ type: "join", playerId: "p1" });
    expect(await second.next()).toMatchObject({ type: "welcome", snapshot: { currentScene: "lobby" } });

    // The stale socket's FIN finally lands. Under the old bug this ran handleLeave
    // and deleted p1 (plus the new socket's mapping); it must now be a no-op.
    first.close();
    // Round-trip on the live (reconnected) socket so the server has surely processed
    // the stale close before we inspect presence.
    second.send({ type: "intent", primitive: { op: "worldSet", key: "k", value: 1 } });
    expect(await second.next()).toMatchObject({ type: "worldSet", key: "k", value: 1 });

    // p1 is still present exactly once — the stale close did not evict them.
    const late = await TestClient.connect(port);
    late.send({ type: "join", playerId: "late" });
    const welcome = await late.next();
    const ids = welcome.snapshot.players.map((p: { id: string }) => p.id).sort();
    expect(ids).toEqual(["late", "p1"]);
  });

  it("rejects a second join on an already-bound socket", async () => {
    const port = await start();
    const client = await TestClient.connect(port);
    client.send({ type: "join", playerId: "p1" });
    await client.next(); // welcome

    // A second join on the same (already-bound) socket is rejected — silently
    // rebinding it to p2 would leave p1 a ghost in the room and double-deliver
    // every broadcast to this one socket. The socket keeps its p1 identity.
    client.send({ type: "join", playerId: "p2" });
    expect(await client.next()).toEqual({ type: "error", message: "already joined" });

    // The socket is still bound as p1 and fully functional.
    client.send({ type: "intent", primitive: { op: "worldSet", key: "k", value: 1 } });
    expect(await client.next()).toMatchObject({ type: "worldSet", key: "k", value: 1 });

    // The room holds exactly p1 — no p2 ghost was conjured by the rejected join.
    const late = await TestClient.connect(port);
    late.send({ type: "join", playerId: "late" });
    const welcome = await late.next();
    const ids = welcome.snapshot.players.map((p: { id: string }) => p.id).sort();
    expect(ids).toEqual(["late", "p1"]);
  });

  it("broadcasts only to joined players, not to every open socket", async () => {
    const port = await start();
    const joined = await TestClient.connect(port);
    const lurker = await TestClient.connect(port); // connected but never joins

    joined.send({ type: "join", playerId: "p1" });
    await joined.next(); // welcome

    // The joined player's intent broadcasts a worldSet. It must reach the joined
    // player and NOT the lurker (who is not a room member).
    joined.send({ type: "intent", primitive: { op: "worldSet", key: "score", value: 7 } });
    expect(await joined.next()).toMatchObject({ type: "worldSet", key: "score", value: 7 });

    // After the broadcast has surely been sent, provoke a direct reply on the
    // lurker's socket. Sockets deliver in FIFO order, so if the worldSet had been
    // broadcast to the lurker it would arrive BEFORE this error; the first message
    // the lurker sees being the error proves it never got the broadcast.
    lurker.send({ type: "ready", scene: "room-2" });
    expect(await lurker.next()).toMatchObject({ type: "error", message: "join before ready" });
  });

  it("rejects an intent from a client that has not joined", async () => {
    const port = await start();
    const client = await TestClient.connect(port);

    client.send({ type: "intent", primitive: { op: "worldSet", key: "score", value: 1 } });
    expect(await client.next()).toMatchObject({ type: "error", message: "join before intent" });
  });
});
