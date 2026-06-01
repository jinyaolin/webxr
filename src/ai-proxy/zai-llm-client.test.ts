import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createZaiLLMClient,
  buildUserPrompt,
  extractContent,
  ZAI_SYSTEM_PROMPT,
  DEFAULT_ZAI_BASE_URL,
  DEFAULT_ZAI_MODEL,
  type FetchLike,
} from "./zai-llm-client.js";
import { generateScene } from "./ai-proxy.js";
import type { ValidationIssue } from "../validation/validate-scene.js";

/**
 * Unit tests for the real z.ai/GLM adapter. The HTTP transport is injected, so
 * the prompt-building + response-parsing logic is exercised with NO network. The
 * live network path is a separate `it.skipIf` test gated on ZAI_LIVE so it never
 * runs in `npm run verify`.
 */

/** A canned chat-completions response body wrapping `content`. */
function chatResponse(content: string): string {
  return JSON.stringify({ choices: [{ message: { role: "assistant", content } }] });
}

/** A fetch stub that records its call and returns a canned ok/err response. */
function stubFetch(
  body: string,
  init: { ok?: boolean; status?: number } = {},
): { fetchFn: FetchLike; calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> } {
  const calls: Array<{ url: string; init: Parameters<FetchLike>[1] }> = [];
  const fetchFn: FetchLike = (url, reqInit) => {
    calls.push({ url, init: reqInit });
    return Promise.resolve({
      ok: init.ok ?? true,
      status: init.status ?? 200,
      text: () => Promise.resolve(body),
    });
  };
  return { fetchFn, calls };
}

const VALID_SCENE_JSON = JSON.stringify({
  version: 1,
  sceneId: "lobby",
  entities: [{ id: "door", model: "door.glb", transform: { position: [0, 0, 0] } }],
});

describe("zai-llm-client — buildUserPrompt (FR-A4 repair loop)", () => {
  it("returns just the description on the first attempt (no prior issues)", () => {
    expect(buildUserPrompt("a quiet temple", undefined)).toBe(
      "Scene description:\na quiet temple",
    );
  });

  it("appends a repair section listing each prior issue on a retry", () => {
    const issues: ValidationIssue[] = [
      { path: "entities.0.id", code: "duplicate_entity_id", message: 'Duplicate id "door".' },
      { path: "", code: "schema", message: "Model output was not valid JSON." },
    ];
    const out = buildUserPrompt("a quiet temple", issues);
    expect(out).toContain("Scene description:\na quiet temple");
    expect(out).toContain("fix exactly these");
    expect(out).toContain("entities.0.id [duplicate_entity_id]: Duplicate id \"door\".");
    // Empty path is surfaced as (root) rather than a blank.
    expect(out).toContain("(root) [schema]: Model output was not valid JSON.");
  });

  it("treats an empty issue list like a first attempt (no repair section)", () => {
    expect(buildUserPrompt("x", [])).toBe("Scene description:\nx");
  });
});

describe("zai-llm-client — extractContent", () => {
  it("pulls the assistant message content out of a chat-completions body", () => {
    expect(extractContent(chatResponse(VALID_SCENE_JSON))).toBe(VALID_SCENE_JSON);
  });

  it("strips a ```json markdown fence the model may have wrapped around it", () => {
    const fenced = "```json\n" + VALID_SCENE_JSON + "\n```";
    expect(extractContent(chatResponse(fenced))).toBe(VALID_SCENE_JSON);
  });

  it("strips a bare ``` fence too", () => {
    const fenced = "```\n" + VALID_SCENE_JSON + "\n```";
    expect(extractContent(chatResponse(fenced))).toBe(VALID_SCENE_JSON);
  });

  it("throws when the response body isn't JSON", () => {
    expect(() => extractContent("<html>gateway timeout</html>")).toThrow(/not valid JSON/);
  });

  it("throws when there are no choices", () => {
    expect(() => extractContent(JSON.stringify({ choices: [] }))).toThrow(/no choices/);
  });

  it("throws when the choice has no string content", () => {
    expect(() => extractContent(JSON.stringify({ choices: [{ message: {} }] }))).toThrow(
      /no string content/,
    );
  });
});

describe("zai-llm-client — createZaiLLMClient", () => {
  // These tests assert the *default* base URL / model resolution, so they must
  // not see an ambient ZAI_BASE_URL / ZAI_MODEL (e.g. when running the live test
  // with those env vars set). Snapshot + clear them per test, restore after.
  let prevBaseUrl: string | undefined;
  let prevModel: string | undefined;
  beforeEach(() => {
    prevBaseUrl = process.env["ZAI_BASE_URL"];
    prevModel = process.env["ZAI_MODEL"];
    delete process.env["ZAI_BASE_URL"];
    delete process.env["ZAI_MODEL"];
  });
  afterEach(() => {
    if (prevBaseUrl === undefined) delete process.env["ZAI_BASE_URL"];
    else process.env["ZAI_BASE_URL"] = prevBaseUrl;
    if (prevModel === undefined) delete process.env["ZAI_MODEL"];
    else process.env["ZAI_MODEL"] = prevModel;
  });

  it("throws when no API key is provided or in the environment", () => {
    // Explicit empty key (don't depend on ambient env in CI).
    expect(() => createZaiLLMClient({ apiKey: "", fetchFn: stubFetch("{}").fetchFn })).toThrow(
      /API key missing/,
    );
  });

  it("posts system + user messages with JSON-mode structured output and bearer auth", async () => {
    const { fetchFn, calls } = stubFetch(chatResponse(VALID_SCENE_JSON));
    const client = createZaiLLMClient({ apiKey: "k-test", fetchFn });

    const raw = await client.complete({ prompt: "a quiet temple", attempt: 1 });
    expect(raw).toBe(VALID_SCENE_JSON);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(`${DEFAULT_ZAI_BASE_URL}/chat/completions`);
    expect(call.init.method).toBe("POST");
    expect(call.init.headers["Authorization"]).toBe("Bearer k-test");
    expect(call.init.headers["Content-Type"]).toBe("application/json");

    const payload = JSON.parse(call.init.body) as {
      model: string;
      response_format: { type: string };
      messages: Array<{ role: string; content: string }>;
    };
    expect(payload.model).toBe(DEFAULT_ZAI_MODEL);
    expect(payload.response_format).toEqual({ type: "json_object" });
    expect(payload.messages[0]).toEqual({ role: "system", content: ZAI_SYSTEM_PROMPT });
    expect(payload.messages[1]!.role).toBe("user");
    expect(payload.messages[1]!.content).toContain("a quiet temple");
  });

  it("folds priorIssues into the user message on a retry (FR-A4)", async () => {
    const { fetchFn, calls } = stubFetch(chatResponse(VALID_SCENE_JSON));
    const client = createZaiLLMClient({ apiKey: "k-test", fetchFn });

    await client.complete({
      prompt: "a temple",
      attempt: 2,
      priorIssues: [{ path: "version", code: "schema", message: "Expected literal 1." }],
    });
    const payload = JSON.parse(calls[0]!.init.body) as {
      messages: Array<{ content: string }>;
    };
    expect(payload.messages[1]!.content).toContain("fix exactly these");
    expect(payload.messages[1]!.content).toContain("version [schema]: Expected literal 1.");
  });

  it("honours a custom baseUrl + model", async () => {
    const { fetchFn, calls } = stubFetch(chatResponse(VALID_SCENE_JSON));
    const client = createZaiLLMClient({
      apiKey: "k-test",
      baseUrl: "https://example.test/v9/",
      model: "glm-custom",
      fetchFn,
    });
    await client.complete({ prompt: "x", attempt: 1 });
    // Trailing slash on baseUrl is normalised away.
    expect(calls[0]!.url).toBe("https://example.test/v9/chat/completions");
    const payload = JSON.parse(calls[0]!.init.body) as { model: string };
    expect(payload.model).toBe("glm-custom");
  });

  it("falls back to ZAI_BASE_URL env when no baseUrl option is given (Coding Plan)", async () => {
    const prev = process.env["ZAI_BASE_URL"];
    process.env["ZAI_BASE_URL"] = "https://api.z.ai/api/coding/paas/v4";
    try {
      const { fetchFn, calls } = stubFetch(chatResponse(VALID_SCENE_JSON));
      const client = createZaiLLMClient({ apiKey: "k-test", fetchFn });
      await client.complete({ prompt: "x", attempt: 1 });
      expect(calls[0]!.url).toBe("https://api.z.ai/api/coding/paas/v4/chat/completions");
    } finally {
      if (prev === undefined) delete process.env["ZAI_BASE_URL"];
      else process.env["ZAI_BASE_URL"] = prev;
    }
  });

  it("prefers an explicit baseUrl option over the ZAI_BASE_URL env var", async () => {
    const prev = process.env["ZAI_BASE_URL"];
    process.env["ZAI_BASE_URL"] = "https://api.z.ai/api/coding/paas/v4";
    try {
      const { fetchFn, calls } = stubFetch(chatResponse(VALID_SCENE_JSON));
      const client = createZaiLLMClient({
        apiKey: "k-test",
        baseUrl: "https://override.test/v1",
        fetchFn,
      });
      await client.complete({ prompt: "x", attempt: 1 });
      expect(calls[0]!.url).toBe("https://override.test/v1/chat/completions");
    } finally {
      if (prev === undefined) delete process.env["ZAI_BASE_URL"];
      else process.env["ZAI_BASE_URL"] = prev;
    }
  });

  it("throws on a non-2xx HTTP response, surfacing the status + body", async () => {
    const { fetchFn } = stubFetch("rate limited", { ok: false, status: 429 });
    const client = createZaiLLMClient({ apiKey: "k-test", fetchFn });
    await expect(client.complete({ prompt: "x", attempt: 1 })).rejects.toThrow(
      /HTTP 429.*rate limited/,
    );
  });

  it("drives the brain end-to-end with a stubbed transport (no network)", async () => {
    const { fetchFn } = stubFetch(chatResponse(VALID_SCENE_JSON));
    const client = createZaiLLMClient({ apiKey: "k-test", fetchFn });
    const result = await generateScene(client, "a lobby with a door");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.scene.sceneId).toBe("lobby");
      expect(result.attempts).toBe(1);
    }
  });
});

/**
 * LIVE end-to-end test against the real z.ai API. Skipped unless ZAI_LIVE is set,
 * so `npm run verify` never makes a network call. Run manually with:
 *   ZAI_LIVE=1 ZAI_API_KEY='...' npx vitest run src/ai-proxy/zai-llm-client.test.ts
 */
describe("zai-llm-client — LIVE (env-gated, skipped in verify)", () => {
  it.skipIf(!process.env["ZAI_LIVE"])(
    "turns a natural-language prompt into a validated Layer 1 scene",
    async () => {
      const client = createZaiLLMClient();
      const result = await generateScene(
        client,
        "A small meditation room: a stone floor, a glowing orb in the centre that the player can gaze at for 2 seconds to play its 'pulse' animation, and a wooden door that loads scene 'garden' when selected.",
      );
      // eslint-disable-next-line no-console
      console.log("LIVE z.ai result:", JSON.stringify(result, null, 2));
      expect(result.ok).toBe(true);
    },
    180_000,
  );
});
