import { describe, it, expect } from "vitest";
import {
  generateScene,
  DEFAULT_MAX_ATTEMPTS,
  type LLMClient,
  type LLMSceneRequest,
} from "./ai-proxy.js";
import type { Scene } from "../scene-schema/scene-schema.js";

/**
 * A scripted fake LLM client: hands back a queued raw string per `complete`
 * call, recording each request so tests can assert the retry/repair wiring
 * (attempt counter, priorIssues feedback) WITHOUT any network, key, or clock.
 * This is the seam that keeps the orchestration brain headless and T1-testable.
 */
class FakeLLMClient implements LLMClient {
  readonly requests: LLMSceneRequest[] = [];
  constructor(private readonly outputs: readonly string[]) {}

  complete(request: LLMSceneRequest): Promise<string> {
    this.requests.push(request);
    const index = this.requests.length - 1;
    const out = this.outputs[index];
    if (out === undefined) {
      throw new Error(`fake client exhausted: no output for attempt ${index + 1}`);
    }
    return Promise.resolve(out);
  }
}

/** A minimal valid Layer 1 scene the validator will accept. */
const VALID_SCENE: Scene = {
  version: 1,
  sceneId: "room-1",
  entities: [
    { id: "floor", model: "floor.glb", transform: { position: [0, 0, 0] } },
  ],
};

const VALID_JSON = JSON.stringify(VALID_SCENE);

describe("generateScene", () => {
  it("returns the validated scene on a first-attempt success", async () => {
    const client = new FakeLLMClient([VALID_JSON]);
    const result = await generateScene(client, "a room with a floor");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scene).toEqual(VALID_SCENE);
    expect(result.attempts).toBe(1);
    expect(result.failures).toEqual([]);
    // First request carries no priorIssues (exactOptionalPropertyTypes: omitted).
    expect(client.requests).toHaveLength(1);
    expect(client.requests[0]).toEqual({ prompt: "a room with a floor", attempt: 1 });
    expect("priorIssues" in client.requests[0]!).toBe(false);
  });

  it("retries with priorIssues then succeeds (repair loop)", async () => {
    // Attempt 1: schema-invalid (version wrong). Attempt 2: valid.
    const invalid = JSON.stringify({ ...VALID_SCENE, version: 2 });
    const client = new FakeLLMClient([invalid, VALID_JSON]);
    const result = await generateScene(client, "fix me");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.scene).toEqual(VALID_SCENE);
    expect(result.attempts).toBe(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.attempt).toBe(1);
    expect(result.failures[0]!.reason).toBe("invalid_scene");
    expect(result.failures[0]!.issues.length).toBeGreaterThan(0);

    // The SECOND request must carry the first attempt's issues back (FR-A4 repair).
    expect(client.requests).toHaveLength(2);
    expect(client.requests[1]!.attempt).toBe(2);
    expect(client.requests[1]!.priorIssues).toEqual(result.failures[0]!.issues);
  });

  it("treats malformed JSON as a retryable invalid attempt, not a throw", async () => {
    const client = new FakeLLMClient(["this is not json {{{", VALID_JSON]);
    const result = await generateScene(client, "flaky model");

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attempts).toBe(2);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.reason).toBe("invalid_json");
    expect(result.failures[0]!.issues).toEqual([]);
    // The repair feedback for malformed JSON is a synthetic schema issue.
    expect(client.requests[1]!.priorIssues).toEqual([
      { path: "", code: "schema", message: "Model output was not valid JSON." },
    ]);
  });

  it("gives up after exhausting the attempt budget (never returns unvalidated)", async () => {
    const bad = JSON.stringify({ version: 2 });
    const client = new FakeLLMClient([bad, bad, bad]);
    const result = await generateScene(client, "hopeless");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("invalid_after_retries");
    expect(result.attempts).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(result.failures).toHaveLength(DEFAULT_MAX_ATTEMPTS);
    expect(client.requests).toHaveLength(DEFAULT_MAX_ATTEMPTS);
    // Every rejected attempt is recorded for the editor to surface (FR-A4).
    for (const f of result.failures) expect(f.reason).toBe("invalid_scene");
  });

  it("rejects content that fails SEMANTIC validation (duplicate ids), not just schema", async () => {
    // Schema-valid shape but two entities share an id — only the semantic layer
    // catches this, proving the brain runs the full validator, not just Zod.
    const dupIds: Scene = {
      version: 1,
      sceneId: "dup",
      entities: [
        { id: "x", model: "a.glb", transform: { position: [0, 0, 0] } },
        { id: "x", model: "b.glb", transform: { position: [1, 0, 0] } },
      ],
    };
    const client = new FakeLLMClient([JSON.stringify(dupIds)]);
    const result = await generateScene(client, "two", { maxAttempts: 1 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.attempts).toBe(1);
    expect(result.failures[0]!.reason).toBe("invalid_scene");
    expect(result.failures[0]!.issues.some((i) => i.code === "duplicate_entity_id")).toBe(true);
  });

  it("honours a custom maxAttempts budget", async () => {
    const bad = "nope";
    const client = new FakeLLMClient([bad, bad, bad, bad, bad]);
    const result = await generateScene(client, "limited", { maxAttempts: 2 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.attempts).toBe(2);
    expect(client.requests).toHaveLength(2);
  });

  it("succeeds without spending the whole budget", async () => {
    const client = new FakeLLMClient([VALID_JSON]);
    const result = await generateScene(client, "easy", { maxAttempts: 5 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attempts).toBe(1);
    // Stops at first success — does not exhaust the budget.
    expect(client.requests).toHaveLength(1);
  });

  it("rejects a non-positive or non-integer maxAttempts", async () => {
    const client = new FakeLLMClient([VALID_JSON]);
    await expect(generateScene(client, "x", { maxAttempts: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(generateScene(client, "x", { maxAttempts: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(generateScene(client, "x", { maxAttempts: 1.5 })).rejects.toBeInstanceOf(RangeError);
    // The client was never called for an invalid budget.
    expect(client.requests).toHaveLength(0);
  });

  it("does not return content that is unvalidated even when the model insists", async () => {
    // The model returns an object with extra/forbidden action types — must never
    // reach the caller as ok:true.
    const forbidden = {
      version: 1,
      sceneId: "evil",
      entities: [
        {
          id: "e",
          model: "m.glb",
          transform: { position: [0, 0, 0] },
          triggers: [{ on: "select", actions: [{ type: "evalJs", code: "drop()" }] }],
        },
      ],
    };
    const client = new FakeLLMClient([JSON.stringify(forbidden)]);
    const result = await generateScene(client, "attack", { maxAttempts: 1 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failures[0]!.reason).toBe("invalid_scene");
  });
});
