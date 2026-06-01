import type { Scene } from "../scene-schema/scene-schema.js";
import {
  validateSceneScript,
  type ValidationIssue,
} from "../validation/validate-scene.js";

/**
 * The AI proxy's pure orchestration brain (Phase 3 headline: 自然語言 → schema
 * 腳本). It turns a designer's natural-language description into a *validated*
 * Layer 1 `Scene`, ready to enter the review queue — and, crucially, NEVER
 * returns content that hasn't passed `validateSceneScript`.
 *
 * Same seam philosophy as the rest of the repo (pure brain + thin adapter):
 *   - The LLM call itself is I/O (network, an API key, a paid quota), so it lives
 *     behind the injected `LLMClient` interface. The real z.ai/GLM client reads
 *     its key from the environment and does the HTTP round-trip; it sits OUTSIDE
 *     the barrel, exactly like the `ws` / Babylon adapters.
 *   - This module is the *brain*: it drives the generate → parse → validate →
 *     retry loop deterministically. Tests inject a scripted fake client, so the
 *     whole thing is headless, deterministic, no-clock, no-real-I/O (§5.2 T1).
 *
 * Requirements pinned here:
 *   - FR-A1: natural-language description → Layer 1 declarative script (default).
 *   - FR-A3: every AI output passes JSON Schema validation + action whitelist
 *     (via `validateSceneScript`) before it may proceed to the review queue.
 *   - FR-A4: on validation failure, automatically retry (feeding the specific
 *     issues back so the model can *repair* rather than regenerate blind); after
 *     the attempt budget is spent, report a typed error — unvalidated content is
 *     never returned or "leaked" onward.
 *   - FR-A5 (structured output / prompt caching) is an *adapter* concern: how the
 *     real client constrains the model and caches the static schema/few-shot. The
 *     brain never assumes the output is well-formed — malformed JSON is just a
 *     retryable invalid attempt.
 *
 * FR-A2 (escalate to a Layer 2 sandbox script only when Layer 1 can't express the
 * intent, and flag it for careful review) is a *later* concern: this module
 * generates the ~80% Layer 1 default. Layer 2 escalation is a separate brain that
 * will *consume* this one's seam.
 */

/** The request handed to the LLM client for one generation attempt. */
export interface LLMSceneRequest {
  /** The natural-language scene description from the designer (FR-A1). */
  readonly prompt: string;
  /** 1-based attempt number — lets the client/telemetry see the retry count. */
  readonly attempt: number;
  /**
   * Validation issues from the previous attempt, present only on retries. The
   * real client folds these into a repair instruction so the model fixes the
   * specific problems instead of regenerating blind (FR-A4 repair loop). The
   * brain hands over *structured* issues; building the model-specific prompt
   * from them is the adapter's job.
   */
  readonly priorIssues?: readonly ValidationIssue[];
}

export interface LLMClient {
  /**
   * Returns the model's raw candidate output — expected to be a JSON string for
   * a Layer 1 `Scene`. The orchestration treats this value as UNTRUSTED: it is
   * JSON-parsed and then run through `validateSceneScript` before it can be
   * returned. A structured-output / JSON-mode client (FR-A5) makes well-formed
   * JSON likely, but it is never assumed — malformed output is simply a
   * retryable invalid attempt.
   */
  complete(request: LLMSceneRequest): Promise<string>;
}

/** Default LLM attempt budget before `generateScene` gives up. */
export const DEFAULT_MAX_ATTEMPTS = 3;

export interface GenerateSceneOptions {
  /** Max LLM attempts before giving up. Must be a positive integer (default 3). */
  readonly maxAttempts?: number;
}

/** Why a single attempt was rejected (kept for audit / telemetry). */
export type AttemptRejection = "invalid_json" | "invalid_scene";

/** One rejected attempt. */
export interface FailedAttempt {
  /** 1-based attempt number. */
  readonly attempt: number;
  readonly reason: AttemptRejection;
  /** Validation issues; empty for `invalid_json` (the output wasn't parseable). */
  readonly issues: readonly ValidationIssue[];
}

/**
 * A typed Result — never an exception for the expected "model couldn't produce
 * valid content" path. `failures` carries every rejected attempt so the editor
 * can surface *why* generation failed (FR-A4 "回報錯誤").
 */
export type GenerateSceneResult =
  | {
      ok: true;
      /** The validated Layer 1 scene — safe to enter the review queue. */
      scene: Scene;
      /** How many attempts it took (1 = first try). */
      attempts: number;
      /** Rejected attempts before success (empty if the first try passed). */
      failures: readonly FailedAttempt[];
    }
  | {
      ok: false;
      reason: "invalid_after_retries";
      /** Attempts spent (equals the budget). */
      attempts: number;
      failures: readonly FailedAttempt[];
    };

/**
 * Drive natural language → validated Layer 1 scene through an injected LLM
 * client, retrying on invalid output until the attempt budget is spent.
 *
 * The loop is the FR-A4 safety contract made concrete: a parsed, *validated*
 * scene is the ONLY thing that can be returned with `ok: true`; anything the
 * model emits that fails JSON parsing or `validateSceneScript` is recorded as a
 * failed attempt and fed back as `priorIssues` for the next try. If no attempt
 * passes, the result is `ok: false` — unvalidated content never escapes.
 */
export async function generateScene(
  client: LLMClient,
  prompt: string,
  options: GenerateSceneOptions = {},
): Promise<GenerateSceneResult> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(
      `maxAttempts must be a positive integer, got ${String(maxAttempts)}`,
    );
  }

  const failures: FailedAttempt[] = [];
  let priorIssues: readonly ValidationIssue[] | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Build the request — only attach `priorIssues` on retries (guard
    // `exactOptionalPropertyTypes`: never set the key to `undefined`).
    const request: LLMSceneRequest =
      priorIssues === undefined
        ? { prompt, attempt }
        : { prompt, attempt, priorIssues };
    const raw = await client.complete(request);

    // 1. Parse JSON. Malformed model output is a *retryable* invalid attempt,
    //    not a thrown error — the brain owns this defensive rule so a flaky
    //    model can't crash the proxy.
    let candidate: unknown;
    try {
      candidate = JSON.parse(raw);
    } catch {
      failures.push({ attempt, reason: "invalid_json", issues: [] });
      priorIssues = [
        { path: "", code: "schema", message: "Model output was not valid JSON." },
      ];
      continue;
    }

    // 2. Validate (schema + action whitelist + semantic invariants). FR-A3: only
    //    validated content may proceed; FR-A4: never return unvalidated content.
    const result = validateSceneScript(candidate);
    if (result.ok) {
      return { ok: true, scene: result.scene, attempts: attempt, failures };
    }
    failures.push({ attempt, reason: "invalid_scene", issues: result.issues });
    priorIssues = result.issues;
  }

  return {
    ok: false,
    reason: "invalid_after_retries",
    attempts: maxAttempts,
    failures,
  };
}
