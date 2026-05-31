import { z } from "zod";
import { TransformSchema, type Scene, type Vec3 } from "../scene-schema/scene-schema.js";
import { interpretEvent, applyEffects } from "../interpreter/interpret.js";
import type { RuntimeEvent, SceneRuntime, Command } from "../interpreter/interpret.js";
import type { XrSceneHost } from "../runtime/fake-scene-runtime.js";
import type { ClientMessage } from "../server/room-server-logic.js";
import { WorldValueSchema } from "../script-primitives/script-primitives.js";
import type { AuthoritativeIntent } from "../script-primitives/script-primitives.js";
import type { WorldValue } from "../room-snapshot/room-session.js";

/**
 * Pure, socket-free client brain — the mirror image of `RoomServerLogic`. It
 * turns inbound server messages into actions on a local `XrSceneHost` (Babylon
 * adapter or fake) and turns local interactions into outbound `ClientMessage`s.
 * No `ws`, no clock: everything is driven by messages, so the whole
 * server↔client loop can be exercised headlessly (pair this with `RoomServerLogic`
 * or drive it over real sockets via `WebSocketRoomClient`).
 *
 * Authoritative-state routing (spec §3.2.1) lives here on the client side: a
 * local `loadScene` intent is NEVER applied locally — it becomes a
 * `requestSwitch` to the server, which runs the all-ready handshake and tells
 * everyone to commit together. Presentational effects run on the host at once.
 *
 * The server speaks in scene *ids* (the authoritative unit); the client resolves
 * those ids to scene *content* through a `SceneCatalog` (the Phase 0 stand-in for
 * asset delivery). If a scene isn't in the catalog the client can't build it, so
 * it withholds `ready` — which makes the room safely abort rather than strand a
 * player on assets they don't have.
 */

/** The id/model/transform an authoritative `spawn` carries (also a snapshot entity). */
const SpawnEntitySchema = z.object({
  id: z.string().min(1),
  model: z.string().min(1),
  transform: TransformSchema,
});

/** Inbound server → client messages, validated at the network boundary. */
export const ServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("welcome"),
    // The snapshot also carries roomId/players/revision (kept via passthrough); we
    // validate only the fields the client consumes — scene, world, spawned entities.
    snapshot: z
      .object({
        currentScene: z.string().min(1),
        world: z.record(z.string(), WorldValueSchema).optional(),
        entities: z.array(SpawnEntitySchema).optional(),
      })
      .passthrough(),
  }),
  z.object({ type: z.literal("prepareScene"), scene: z.string().min(1) }),
  z.object({ type: z.literal("commitScene"), scene: z.string().min(1) }),
  z.object({ type: z.literal("abortSwitch"), scene: z.string().min(1), reason: z.literal("timeout") }),
  z.object({ type: z.literal("worldSet"), key: z.string().min(1), value: WorldValueSchema }),
  SpawnEntitySchema.extend({ type: z.literal("spawn") }),
  z.object({ type: z.literal("despawn"), id: z.string().min(1) }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);

/** Resolves an authoritative scene id to its Layer 1 content (asset stand-in). */
export type SceneCatalog = Record<string, Scene>;

export class RoomClientLogic {
  /** The scene currently built on the host (undefined until the first welcome). */
  private current: Scene | undefined;
  /** Replica of the room's shared world map: seeded on welcome, updated by worldSet. */
  private world: Record<string, WorldValue> = {};
  /** Scene ids the server asked for that aren't in our catalog (observability). */
  readonly missingScenes: string[] = [];

  constructor(
    private readonly playerId: string,
    private readonly host: XrSceneHost,
    private readonly catalog: SceneCatalog,
  ) {}

  get currentSceneId(): string | undefined {
    return this.current?.sceneId;
  }

  /** The client's replica of the authoritative shared world state. */
  get worldState(): Readonly<Record<string, WorldValue>> {
    return this.world;
  }

  /** First thing to send once connected: announce presence to the room. */
  join(position?: Vec3): ClientMessage {
    return position === undefined
      ? { type: "join", playerId: this.playerId }
      : { type: "join", playerId: this.playerId, position };
  }

  /** Handle one server message: drive the host, return any outbound replies. */
  receive(raw: unknown): ClientMessage[] {
    const parsed = ServerMessageSchema.safeParse(raw);
    if (!parsed.success) return [];
    const message = parsed.data;
    switch (message.type) {
      case "welcome": {
        // Adopt the authoritative world, then build the scene and replay any
        // entities spawned in it (late join, FR-X7) — only if we hold its assets.
        this.world = { ...(message.snapshot.world ?? {}) };
        if (this.show(message.snapshot.currentScene)) {
          for (const e of message.snapshot.entities ?? []) {
            this.host.spawn({ id: e.id, model: e.model, transform: e.transform });
          }
        }
        return [];
      }
      case "prepareScene": {
        // Only confirm ready once we actually hold the scene's assets.
        if (this.catalog[message.scene] === undefined) {
          this.missingScenes.push(message.scene);
          return [];
        }
        return [{ type: "ready", scene: message.scene }];
      }
      case "commitScene":
        // A real switch clears spawned entities (the server cleared its own), so
        // loadScene alone is enough — no replay.
        this.show(message.scene);
        return [];
      case "worldSet":
        this.world[message.key] = message.value;
        return [];
      case "spawn":
        this.host.spawn({ id: message.id, model: message.model, transform: message.transform });
        return [];
      case "despawn":
        this.host.despawn(message.id);
        return [];
      case "abortSwitch":
      case "error":
        return [];
    }
  }

  /**
   * Raise a local interaction. Presentational effects run on the host
   * immediately; a scene-change effect is routed to the server as an
   * authoritative `requestSwitch` (never applied locally).
   */
  interact(event: RuntimeEvent): ClientMessage[] {
    if (this.current === undefined) return [];
    const outbound: ClientMessage[] = [];
    const routed: SceneRuntime = {
      playAnim: (target, clip, loop) => this.host.playAnim(target, clip, loop),
      playSound: (sound, volume) => this.host.playSound(sound, volume),
      setVisible: (target, visible) => this.host.setVisible(target, visible),
      sendSceneChangeIntent: (sceneId) => {
        outbound.push({ type: "requestSwitch", toScene: sceneId });
      },
    };
    applyEffects(interpretEvent(this.current, event), routed);
    return outbound;
  }

  /**
   * Dispatch a Layer 2 sandbox-eval's routed output (the §3.2.1 *send* half, the
   * mirror of `interact`). The presentational `commands` run on the host at once —
   * the very same `SceneRuntime` surface a Layer 1 interpret uses — while each
   * authoritative `intent` becomes an outbound `{ type: "intent", primitive }` for
   * the server to validate, arbitrate and broadcast; an intent is NEVER applied
   * locally (a `loadScene` rides the all-ready handshake server-side, not a local
   * switch). Accepts the split shape `runSandbox`/`routePrimitives` produce; the
   * `rejected`/quota accounting they also carry is the sandbox adapter's concern,
   * so it is ignored here.
   */
  dispatchScript(routing: {
    commands: readonly Command[];
    intents: readonly AuthoritativeIntent[];
  }): ClientMessage[] {
    applyEffects(routing.commands, this.host);
    return routing.intents.map(toIntentMessage);
  }

  /** Build `sceneId` on the host; returns whether we held its assets (false ⇒ withheld). */
  private show(sceneId: string): boolean {
    const scene = this.catalog[sceneId];
    if (scene === undefined) {
      this.missingScenes.push(sceneId);
      return false;
    }
    this.host.loadScene(scene);
    this.current = scene;
    return true;
  }
}

/**
 * Strip a classified {@link AuthoritativeIntent} back to its wire primitive and
 * wrap it as an `intent` client message. The server re-validates that primitive
 * against the SAME `ScriptPrimitiveSchema` whitelist, so the trip is round-safe.
 */
function toIntentMessage(intent: AuthoritativeIntent): ClientMessage {
  switch (intent.op) {
    case "worldSet":
      return { type: "intent", primitive: { op: "worldSet", key: intent.key, value: intent.value } };
    case "loadScene":
      return { type: "intent", primitive: { op: "loadScene", sceneId: intent.sceneId } };
    case "spawn":
      return {
        type: "intent",
        primitive: { op: "spawn", id: intent.id, model: intent.model, transform: intent.transform },
      };
    case "despawn":
      return { type: "intent", primitive: { op: "despawn", id: intent.id } };
  }
}
