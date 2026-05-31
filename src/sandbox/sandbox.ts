import {
  parsePrimitive,
  classifyPrimitive,
  type ScriptPrimitive,
  type AuthoritativeIntent,
  type RejectedPrimitive,
} from "../script-primitives/script-primitives.js";
import type { Command } from "../interpreter/interpret.js";
import type { WorldValue } from "../room-snapshot/room-session.js";
import type { Entity } from "../scene-schema/scene-schema.js";

/**
 * Layer 2 sandbox **host brain** — the headless, deterministic core that sits
 * behind the (engine-side) QuickJS/WASM evaluator. Where {@link parsePrimitive}
 * /{@link classifyPrimitive} ratified the *vocabulary* and *routing* (spec §3.2
 * "設計重點" + §3.2.1), this module ratifies the *resource discipline* the spec
 * mandates for that vocabulary: a Layer 2 sandbox must bound **time + memory +
 * API whitelist + API quota/rate** ("光限時不夠，要防記憶體耗盡與透過合法 API
 * 洗版/騷擾" — limiting time alone is not enough; a script must not be able to
 * exhaust memory or grief the room by *spamming the whitelisted API*).
 *
 * Of those four limits, three need the real engine and are therefore the thin
 * adapter's job — **time** (a QuickJS interrupt handler), **memory** (the QuickJS
 * heap cap), and the **whitelist injection** (only our host functions exist in the
 * sandbox global). The fourth — **API call quota** — is pure arithmetic over the
 * stream of calls a script makes, so it lives here where it is fully unit-testable
 * (no engine, no clock, no I/O — §5.2 T1), exactly the seam philosophy the rest of
 * the repo follows (pure brain + thin transport).
 *
 * The real adapter wires each whitelisted host function (the JS `worldSet`,
 * `spawn`, `playAnim`, … the script can call) to {@link ScriptSandbox.call}: the
 * host validates the call against the whitelist, charges it against the per-eval
 * quota, and buffers it. The read/control surface the script reads *back*
 * (`world.get(key)`, `getEntity(id)`) is served by {@link ScriptSandbox.worldGet}
 * /{@link ScriptSandbox.getEntity} over an injected read-only snapshot of the
 * client's replicated world; reads do not cross the boundary as state changes and
 * are **not** charged against the mutation quota (read-spam is bounded by the
 * engine's *time* limit, not the call budget). `on(event, cb)` keeps a JS closure
 * alive inside the sandbox and so stays entirely engine-side — intentionally not
 * modelled here, the same boundary {@link parsePrimitive} draws.
 *
 * When the script finishes, {@link ScriptSandbox.finish} performs the §3.2.1 split
 * of the buffered (already-validated) calls into local `commands` vs server-bound
 * `intents` — byte-identical to {@link classifyPrimitive}, so a sandbox-eval feeds
 * the very same downstream as a Layer 1 interpret. The true QuickJS/WASM evaluator
 * and the server-side intent arbitration are later adapters that *consume* this.
 */

/**
 * The resource-limit policy for one Layer 2 script evaluation. Only `maxCalls` is
 * enforced by this pure host (the anti-spam call budget); `maxMillis` and
 * `maxMemoryBytes` are declared here as the single source of truth for the whole
 * policy but are enforced by the engine adapter (QuickJS interrupt + heap cap),
 * since they cannot be observed without the real evaluator.
 */
export interface SandboxLimits {
  /** Max whitelisted API calls one evaluation may make before further calls are dropped. */
  maxCalls: number;
  /** Wall-clock budget for one evaluation — enforced by the engine adapter, not here. */
  maxMillis?: number;
  /** Heap budget for one evaluation — enforced by the engine adapter, not here. */
  maxMemoryBytes?: number;
}

/** Construction inputs for a {@link ScriptSandbox}: the limits plus the read snapshot. */
export interface SandboxOptions {
  limits: SandboxLimits;
  /** Read-only snapshot of the replicated world, backing `world.get(key)`. */
  world?: Record<string, WorldValue>;
  /** Current scene's entities keyed by id, backing `getEntity(id)`. */
  entities?: Record<string, Entity>;
}

/** The outcome of a single {@link ScriptSandbox.call} — what the host function should do next. */
export type SandboxCallOutcome =
  /** Accepted and buffered; the validated primitive is echoed for logging. */
  | { ok: true; primitive: ScriptPrimitive }
  /** Whitelist-rejected (malformed / unknown op); the adapter should throw inside the sandbox. */
  | { ok: false; reason: "rejected"; issues: { path: string; message: string }[] }
  /** Over the per-eval call budget; the adapter should abort the script (anti-spam). */
  | { ok: false; reason: "quota_exceeded"; limit: number };

/**
 * The result of one completed evaluation: the §3.2.1 routing of every accepted
 * call, plus the whitelist rejections and the quota accounting an auditor needs.
 */
export interface SandboxResult {
  /** Presentational effects to run locally now (in call order). */
  commands: Command[];
  /** Authoritative changes to send to the server for arbitration (in call order). */
  intents: AuthoritativeIntent[];
  /** Calls rejected by the whitelist, with their per-eval call index. */
  rejected: RejectedPrimitive[];
  /** How many calls were charged against the budget (accepted + rejected; excludes quota-dropped). */
  callCount: number;
  /** Whether at least one call was dropped because the quota was already spent. */
  quotaExceeded: boolean;
}

/**
 * One untrusted script evaluation. Stateful (it accumulates the call stream and
 * spends the quota) but deterministic and headless: feed it calls, read back the
 * snapshot, then {@link finish}. Reusable across evaluations via {@link reset}.
 */
export class ScriptSandbox {
  private readonly limits: SandboxLimits;
  private readonly world: Record<string, WorldValue>;
  private readonly entities: Record<string, Entity>;

  private attempts = 0;
  private quotaSpent = false;
  private readonly buffer: ScriptPrimitive[] = [];
  private readonly rejections: RejectedPrimitive[] = [];

  constructor(options: SandboxOptions) {
    this.limits = options.limits;
    this.world = options.world ?? {};
    this.entities = options.entities ?? {};
  }

  /**
   * Read a key of the replicated world snapshot (`world.get`). Not charged
   * against the quota. An untrusted script controls `key`, and the snapshot is a
   * plain object whose prototype chain includes `Object.prototype`, so a bare
   * `this.world[key]` would leak inherited members — `world.get("toString")`
   * would hand the script a live host function instead of `undefined`. Guard the
   * read to own keys only (mirrors `setWorld`'s own-key no-op check) so an absent
   * key always reads back `undefined`.
   */
  worldGet(key: string): WorldValue | undefined {
    return Object.prototype.hasOwnProperty.call(this.world, key) ? this.world[key] : undefined;
  }

  /**
   * Look up an entity of the current scene by id (`getEntity`). Not charged
   * against the quota. Returns a **deep clone**, not the live snapshot object:
   * the injected `entities` map is the host's read-only world view, and an
   * `Entity` is a nested value (transform / triggers), so handing out the
   * reference would let a script reach in and mutate the host's snapshot through
   * the returned object — silently corrupting later `getEntity`/`world.get` reads
   * within the same eval. Cloning keeps the read surface genuinely read-only.
   * (The real QuickJS adapter marshals across the WASM boundary by copy anyway,
   * so this mirrors the engine's actual semantics.)
   *
   * Guarded to own keys: the script controls `id`, and a bare `this.entities[id]`
   * would walk the prototype chain — `getEntity("valueOf")` would resolve an
   * inherited *function*, which then throws `DataCloneError` in `structuredClone`
   * (an untrusted-input host crash). An absent id must read back `undefined`.
   */
  getEntity(id: string): Entity | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.entities, id)) return undefined;
    const entity = this.entities[id];
    return entity === undefined ? undefined : structuredClone(entity);
  }

  /**
   * Charge one whitelisted API call against the quota and, if it fits, validate
   * and buffer it. The quota is checked *before* validation so that spamming
   * malformed calls cannot dodge the budget. Once the budget is spent, every
   * further call is dropped (and flagged) rather than buffered.
   */
  call(raw: unknown): SandboxCallOutcome {
    if (this.attempts >= this.limits.maxCalls) {
      this.quotaSpent = true;
      return { ok: false, reason: "quota_exceeded", limit: this.limits.maxCalls };
    }
    const index = this.attempts;
    this.attempts += 1;

    const parsed = parsePrimitive(raw);
    if (!parsed.ok) {
      this.rejections.push({ index, issues: parsed.issues });
      return { ok: false, reason: "rejected", issues: parsed.issues };
    }
    this.buffer.push(parsed.primitive);
    return { ok: true, primitive: parsed.primitive };
  }

  /** Split every accepted call into local commands vs server-bound intents (§3.2.1). */
  finish(): SandboxResult {
    const commands: Command[] = [];
    const intents: AuthoritativeIntent[] = [];
    for (const primitive of this.buffer) {
      const effect = classifyPrimitive(primitive);
      if (effect.kind === "intent") intents.push(effect);
      else commands.push(effect);
    }
    return {
      commands,
      intents,
      rejected: [...this.rejections],
      callCount: this.attempts,
      quotaExceeded: this.quotaSpent,
    };
  }

  /** Clear the call stream and budget for the next evaluation (the snapshot is kept). */
  reset(): void {
    this.attempts = 0;
    this.quotaSpent = false;
    this.buffer.length = 0;
    this.rejections.length = 0;
  }
}

/**
 * Drive a whole batch of primitive calls through a fresh sandbox under one quota
 * and return the routing — the headless analog of {@link classifyPrimitive}'s
 * batch sibling `routePrimitives`, but with the per-eval call budget applied
 * (calls past the budget are dropped, not routed). The real adapter calls
 * {@link ScriptSandbox.call} incrementally as the script runs; this is the
 * all-at-once convenience used where the call list is already known.
 */
export function runSandbox(calls: readonly unknown[], limits: SandboxLimits): SandboxResult {
  const sandbox = new ScriptSandbox({ limits });
  for (const call of calls) sandbox.call(call);
  return sandbox.finish();
}
