import { z } from "zod";
import { TransformSchema, type Transform } from "../scene-schema/scene-schema.js";
import { DEFAULT_LOOP, DEFAULT_VOLUME, type Command } from "../interpreter/interpret.js";
import type { WorldValue } from "../room-snapshot/room-session.js";

/**
 * Layer 2 sandbox API — the **primitive vocabulary** and the **authoritative vs.
 * presentational routing** for it. This module ratifies the two hardest-to-reverse
 * Phase 1 decisions (spec §3.2 "設計重點" + §3.2.1):
 *
 *   Decision 1 — the API primitive set (the framework's capability ceiling).
 *     Per the spec, the goal is NOT to enumerate every action but to offer a small,
 *     **orthogonal, composable, coarse-grained** set of primitives. The minimal core
 *     here is exactly that:
 *       • `worldSet`  — write one key of the shared, authoritative scalar KV store.
 *                        Score, scene progress, "who holds what", flags etc. ALL reduce
 *                        to scalar KV, so a single primitive covers them — nothing
 *                        bespoke per game concept.
 *       • `loadScene` — scene progression.
 *       • `spawn` / `despawn` — entity lifecycle in the shared scene.
 *       • `playAnim` / `playSound` / `setVisible` — purely presentational effects
 *                        (shape-identical to the Layer 1 actions, so they dispatch
 *                        through the very same {@link Command} surface).
 *     Anything outside this set is rejected by {@link parsePrimitive} — the same
 *     whitelist discipline Layer 1 actions get (FR-S2 / FR-S10 / the action whitelist).
 *     Read/control-flow surface (`world.get(key)`, `getEntity(id)`, `on(event, cb)`)
 *     is resolved *inside* the sandbox against the client's replicated world snapshot;
 *     it never crosses the boundary as a state change, so it needs neither whitelisting
 *     for mutation nor authoritative routing and is intentionally not modelled here.
 *
 *   Decision 2 — execution location (§3.2.1). The ratified default: scripts evaluate
 *     in the CLIENT sandbox; any primitive that changes **authoritative state** is
 *     emitted as a typed *intent* for the server to validate / arbitrate / broadcast
 *     (the server never runs untrusted scripts — a small, safe surface, no QuickJS on
 *     the single-threaded Node path). Purely presentational primitives run locally as
 *     *commands*, no server round-trip. This is the exact same `intent` vs `command`
 *     split the Layer 1 interpreter already makes — {@link classifyPrimitive} maps each
 *     Layer 2 primitive onto it, and {@link routePrimitives} performs the §3.2.1 split
 *     a client sandbox-eval would feed downstream.
 *
 * Pure + headless + deterministic (§5.2 T1): no sandbox, no clock, no I/O. The real
 * QuickJS/WASM sandbox (resource limits, API quota) and the server arbitration are
 * later adapters that *consume* this vocabulary; the capability ceiling and routing
 * rules live here so they stay unit-testable and hard to drift.
 */

/**
 * The runtime gate for a shared world KV value. Restricted to JSON scalars on
 * purpose: scalars are the orthogonal substrate every authoritative concept
 * (score, progress, ownership, flags) composes from, and they keep the audit /
 * diff / serialization surface minimal. Arrays/objects are deliberately out of
 * the minimal core. The inferred shape is room-snapshot's {@link WorldValue} —
 * the same value the session's world map holds — so the two never drift. The
 * number arm is `.finite()`: `z.number()` accepts ±Infinity, which must not reach
 * authoritative world state (it poisons every downstream score/progress reduce
 * and serializes as `null` in JSON), so worldSet values are gated to finite.
 */
export const WorldValueSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

/**
 * The whitelisted Layer 2 primitive vocabulary — a closed discriminated union on
 * `op`. This union *is* the capability ceiling: anything not described here cannot
 * be expressed, so a malicious or hallucinated call is rejected at the boundary.
 */
export const ScriptPrimitiveSchema = z.discriminatedUnion("op", [
  // --- Authoritative (→ server-arbitrated intent) ---------------------------
  z.object({
    op: z.literal("worldSet"),
    key: z.string().min(1),
    value: WorldValueSchema,
  }),
  z.object({
    op: z.literal("loadScene"),
    sceneId: z.string().min(1),
  }),
  z.object({
    op: z.literal("spawn"),
    id: z.string().min(1),
    model: z.string().min(1),
    transform: TransformSchema,
  }),
  z.object({
    op: z.literal("despawn"),
    id: z.string().min(1),
  }),
  // --- Presentational (→ local command, no server hop) ----------------------
  z.object({
    op: z.literal("playAnim"),
    target: z.string().min(1),
    clip: z.string().min(1),
    loop: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("playSound"),
    sound: z.string().min(1),
    volume: z.number().min(0).max(1).optional(),
  }),
  z.object({
    op: z.literal("setVisible"),
    target: z.string().min(1),
    visible: z.boolean(),
  }),
]);

export type ScriptPrimitive = z.infer<typeof ScriptPrimitiveSchema>;
export type PrimitiveOp = ScriptPrimitive["op"];

/** Whether a primitive changes authoritative state or is purely presentational. */
export type PrimitiveKind = "authoritative" | "presentational";

/** The ops that mutate authoritative state and therefore route through the server. */
const AUTHORITATIVE_OPS: ReadonlySet<PrimitiveOp> = new Set([
  "worldSet",
  "loadScene",
  "spawn",
  "despawn",
]);

/** Classify a primitive for §3.2.1 routing. */
export function primitiveKind(primitive: ScriptPrimitive): PrimitiveKind {
  return AUTHORITATIVE_OPS.has(primitive.op) ? "authoritative" : "presentational";
}

/**
 * An authoritative-state change a Layer 2 primitive requests. Like the Layer 1
 * interpreter's `Intent`, these are NEVER applied client-side — they are sent to
 * the server, which validates and arbitrates before broadcasting (§3.2.1). The
 * `loadScene` member is shape-compatible with the interpreter's `Intent` so both
 * layers' scene-change intents unify downstream.
 */
export type AuthoritativeIntent =
  | { kind: "intent"; op: "worldSet"; key: string; value: WorldValue }
  | { kind: "intent"; op: "loadScene"; sceneId: string }
  | { kind: "intent"; op: "spawn"; id: string; model: string; transform: Transform }
  | { kind: "intent"; op: "despawn"; id: string };

/**
 * The effect a primitive produces: a local {@link Command} (reused verbatim from
 * the Layer 1 interpreter, so presentational primitives dispatch through the exact
 * same `SceneRuntime` surface) or an {@link AuthoritativeIntent} for the server.
 */
export type PrimitiveEffect = Command | AuthoritativeIntent;

/**
 * Map a (validated) primitive to its effect, applying the same presentational
 * defaults as the Layer 1 interpreter (`loop` → false, `volume` → 1) so a Layer 2
 * `playAnim` and a Layer 1 `playAnim` are byte-identical commands. The defaults
 * are imported from the interpreter (not re-declared) so the two can never drift.
 */
export function classifyPrimitive(primitive: ScriptPrimitive): PrimitiveEffect {
  switch (primitive.op) {
    case "worldSet":
      return { kind: "intent", op: "worldSet", key: primitive.key, value: primitive.value };
    case "loadScene":
      return { kind: "intent", op: "loadScene", sceneId: primitive.sceneId };
    case "spawn":
      return {
        kind: "intent",
        op: "spawn",
        id: primitive.id,
        model: primitive.model,
        transform: primitive.transform,
      };
    case "despawn":
      return { kind: "intent", op: "despawn", id: primitive.id };
    case "playAnim":
      return {
        kind: "command",
        op: "playAnim",
        target: primitive.target,
        clip: primitive.clip,
        loop: primitive.loop ?? DEFAULT_LOOP,
      };
    case "playSound":
      return {
        kind: "command",
        op: "playSound",
        sound: primitive.sound,
        volume: primitive.volume ?? DEFAULT_VOLUME,
      };
    case "setVisible":
      return {
        kind: "command",
        op: "setVisible",
        target: primitive.target,
        visible: primitive.visible,
      };
  }
}

/** A primitive call rejected by the whitelist, with Zod's dotted-path issues. */
export interface RejectedPrimitive {
  /** Index of the offending call in the input batch. */
  index: number;
  issues: { path: string; message: string }[];
}

export type ParsePrimitiveResult =
  | { ok: true; primitive: ScriptPrimitive }
  | { ok: false; issues: { path: string; message: string }[] };

/**
 * Validate one untrusted primitive call against the whitelist (the boundary the
 * server enforces on intents per FR-S10, and the client enforces before running a
 * presentational command). Returns a typed Result — never throws.
 *
 * **Structural-only by design — target existence is enforced downstream.** Unlike
 * the Layer 1 validator (`validateSceneScript`, which checks an action's target id
 * refers to an entity *declared in the same scene*), this gate does NOT check
 * whether a primitive's `target` / `id` names an entity that exists. The asymmetry
 * is deliberate, not an omission:
 *   • A sandbox script runs against a **live, evolving world** — it may `spawn` an
 *     entity then `setVisible` it in the same batch, or target an entity another
 *     player spawned a moment ago. There is no single static scene to bind a name
 *     against at parse time; the authoritative entity set only exists at *dispatch*
 *     time — on the server (authoritative ops) and on each client's host
 *     (presentational ops).
 *   • So existence is enforced exactly where the truth lives, the same seam
 *     philosophy as the rest of the codebase:
 *       – presentational commands (`playAnim` / `setVisible` / `playSound`) **no-op**
 *         on a missing target in the runtime: `FakeSceneRuntime` and
 *         `BabylonSceneRuntime` both early-return when the mesh/entity is absent
 *         (pinned by `runSceneHostContract`'s "ignores commands targeting an entity
 *         that was never built"), so a stale sandbox can't crash a client.
 *       – authoritative intents (`worldSet` / `spawn` / `despawn` / `loadScene`) are
 *         arbitrated by the server, the only place that can reconcile a name against
 *         the real session state before broadcasting.
 *   This module owns the *whitelist* (capability ceiling) and the *routing*; binding
 *   a name to a thing is the downstream layers' job — doing it here would be both
 *   impossible (no live world to consult) and a false sense of safety.
 */
export function parsePrimitive(input: unknown): ParsePrimitiveResult {
  const parsed = ScriptPrimitiveSchema.safeParse(input);
  if (parsed.success) return { ok: true, primitive: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

/** The §3.2.1 routing of a sandbox-eval's primitive calls. */
export interface PrimitiveRouting {
  /** Presentational effects to run locally now (in input order). */
  commands: Command[];
  /** Authoritative changes to send to the server for arbitration (in input order). */
  intents: AuthoritativeIntent[];
  /** Calls rejected by the whitelist (in input order). */
  rejected: RejectedPrimitive[];
}

/**
 * The headless heart of §3.2.1 for Layer 2: take the ordered primitive calls a
 * client sandbox-eval emitted, whitelist-validate each, and split them into
 * locally-runnable commands vs. server-bound authoritative intents (plus any
 * rejects). Order is preserved within each bucket. Pure: it routes, it does not
 * dispatch — the caller runs `commands` on its runtime and ships `intents` to the
 * server.
 */
export function routePrimitives(calls: readonly unknown[]): PrimitiveRouting {
  const routing: PrimitiveRouting = { commands: [], intents: [], rejected: [] };
  for (const [index, call] of calls.entries()) {
    const parsed = parsePrimitive(call);
    if (!parsed.ok) {
      routing.rejected.push({ index, issues: parsed.issues });
      continue;
    }
    const effect = classifyPrimitive(parsed.primitive);
    if (effect.kind === "intent") routing.intents.push(effect);
    else routing.commands.push(effect);
  }
  return routing;
}
