import type { LLMClient, LLMSceneRequest } from "./ai-proxy.js";
import type { ValidationIssue } from "../validation/validate-scene.js";

/**
 * Real z.ai / GLM adapter for the AI proxy's `LLMClient` seam — the thin,
 * I/O-bearing half of the Phase 3 「自然語言 → 已驗證 Layer 1 腳本」 pipeline.
 *
 * The pure brain (`generateScene` in `ai-proxy.ts`) owns the generate → parse →
 * validate → retry loop and NEVER returns content that hasn't passed
 * `validateSceneScript`. This module is the only part that does real I/O: it
 * reads the API key from the environment and does the HTTP round-trip to z.ai's
 * OpenAI-compatible chat-completions endpoint. So, exactly like the `ws` /
 * Babylon adapters, it lives OUTSIDE the barrel (`src/index.ts` never re-exports
 * it) — headless/browser consumers and the pure brain don't pull in a network
 * client or an API key.
 *
 * What it implements:
 *   - FR-A1: forwards the designer's natural-language description to the model.
 *   - FR-A4: on a retry, folds the previous attempt's `priorIssues` into a
 *     repair instruction so the model *fixes the specific problems* instead of
 *     regenerating blind. (The brain hands over structured issues; turning them
 *     into a model prompt is this adapter's job, by design.)
 *   - FR-A5: constrains the model with `response_format: { type: "json_object" }`
 *     (structured / JSON output) and keeps the large static schema instruction in
 *     a dedicated system message so an upstream prompt cache can reuse it.
 *
 * It deliberately does NOT validate or parse the scene — that is the brain's job
 * (the value returned here is UNTRUSTED model output). The only post-processing
 * is a defensive unwrap of accidental markdown code fences, since even JSON-mode
 * models occasionally wrap output; anything still malformed is simply a retryable
 * invalid attempt as far as the brain is concerned.
 *
 * The HTTP transport (`fetch`) is injectable so the prompt-building and
 * response-parsing logic is unit-testable with no network; the live network path
 * is exercised only by an env-gated test (skipped in `npm run verify`).
 */

/**
 * z.ai's default OpenAI-compatible API base (chat-completions lives under it).
 * This is the general pay-as-you-go (PAYG) base.
 *
 * NOTE on z.ai **GLM Coding Plan** subscriptions: a Coding Plan key bills through
 * a *different* OpenAI-compatible base — `https://api.z.ai/api/coding/paas/v4` —
 * NOT this PAYG one. Pointing a Coding Plan key at the PAYG base makes the request
 * authenticate but fail with HTTP 429 "insufficient balance" (z.ai error 1113),
 * because the subscription quota only applies on the coding endpoint. Override
 * via `options.baseUrl` or the `ZAI_BASE_URL` env var when using a Coding Plan key
 * (no code change needed). The Anthropic-format coding endpoint
 * (`https://api.z.ai/api/anthropic`, `/v1/messages`) is a different protocol this
 * OpenAI-shaped adapter does not speak — use the `coding/paas/v4` base here.
 */
export const DEFAULT_ZAI_BASE_URL = "https://api.z.ai/api/paas/v4";

/**
 * Default GLM model. z.ai exposes the GLM family over an OpenAI-compatible API;
 * `glm-4.6` is the current general-purpose flagship. Override via options/env to
 * track a newer model without touching code.
 */
export const DEFAULT_ZAI_MODEL = "glm-4.6";

/** The minimal `fetch` surface this adapter needs (so tests can inject a stub). */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface ZaiLLMClientOptions {
  /**
   * The z.ai API key. Defaults to `process.env.ZAI_API_KEY`. NEVER hard-code a
   * key or commit one — it is read from the environment at call time.
   */
  readonly apiKey?: string;
  /**
   * API base URL (default: `process.env.ZAI_BASE_URL` or
   * {@link DEFAULT_ZAI_BASE_URL}). For a **GLM Coding Plan** key set this to
   * `https://api.z.ai/api/coding/paas/v4` so the subscription quota applies.
   */
  readonly baseUrl?: string;
  /** Model id (default {@link DEFAULT_ZAI_MODEL}, or `process.env.ZAI_MODEL`). */
  readonly model?: string;
  /**
   * Sampling temperature. Low by default — scene generation wants determinism
   * and schema adherence, not creativity in JSON structure.
   */
  readonly temperature?: number;
  /** Injectable HTTP transport (default: global `fetch`). */
  readonly fetchFn?: FetchLike;
}

/** A single chat message in the request. */
interface ChatMessage {
  readonly role: "system" | "user";
  readonly content: string;
}

/**
 * The system instruction: the authoritative description of the Layer 1 Scene
 * schema the model must emit. Kept static (no per-request interpolation) so a
 * prompt cache can reuse it across attempts and designers (FR-A5). It mirrors
 * `scene-schema.ts` — the brain re-validates the output, so this is guidance, not
 * the security boundary.
 */
export const ZAI_SYSTEM_PROMPT = [
  "You generate scenes for a WebXR multiplayer scene editor.",
  "Output ONLY a single JSON object — no markdown, no code fences, no prose.",
  "The JSON must conform exactly to this Layer 1 Scene schema:",
  "",
  "{",
  '  "version": 1,                       // literal number 1',
  '  "sceneId": "<non-empty string>",',
  '  "entities": [                        // array (may be empty)',
  "    {",
  '      "id": "<unique non-empty string>",',
  '      "model": "<non-empty model name, e.g. \\"door.glb\\">",',
  '      "transform": {',
  '        "position": [x, y, z],         // required, finite numbers',
  '        "rotation": [x, y, z],         // optional, Euler radians',
  '        "scale": [x, y, z]             // optional',
  "      },",
  '      "visible": true,                 // optional boolean; omit = visible',
  '      "triggers": [                    // optional',
  "        {",
  '          "on": "gaze",                // one of: gaze | select | playerEnter | proximity',
  '          "duration": 1.0,             // optional, non-negative seconds (e.g. gaze dwell)',
  '          "actions": [                 // non-empty; each action is one of:',
  '            { "type": "playAnim", "target": "<entity id>", "clip": "<clip>", "loop": true },',
  '            { "type": "loadScene", "sceneId": "<scene id>" },',
  '            { "type": "playSound", "sound": "<sound>", "volume": 0.8 },',
  '            { "type": "setVisible", "target": "<entity id>", "visible": false }',
  "          ]",
  "        }",
  "      ]",
  "    }",
  "  ],",
  '  "assetBudget": {                      // optional',
  '    "maxTriangles": 100000,            // optional positive integer',
  '    "maxTextureMB": 64                 // optional positive number',
  "  }",
  "}",
  "",
  "Hard rules:",
  "- entity ids must be unique within the scene.",
  '- a playAnim/setVisible "target" must reference an entity id that exists in the scene.',
  "- every number must be finite (never Infinity or NaN).",
  "- only the four action types above are allowed; no other fields or action types.",
  "- emit valid JSON parseable by JSON.parse.",
].join("\n");

/**
 * Build the user message for one attempt. On a retry it appends a clearly
 * delimited repair section listing the prior validation issues (FR-A4), so the
 * model fixes those specific problems rather than regenerating from scratch.
 */
export function buildUserPrompt(
  prompt: string,
  priorIssues: readonly ValidationIssue[] | undefined,
): string {
  const base = `Scene description:\n${prompt}`;
  if (priorIssues === undefined || priorIssues.length === 0) return base;
  const lines = priorIssues.map(
    (issue) =>
      `- ${issue.path === "" ? "(root)" : issue.path} [${issue.code}]: ${issue.message}`,
  );
  return [
    base,
    "",
    "Your previous output was rejected for these validation issues — fix exactly these and re-emit the full corrected JSON object:",
    ...lines,
  ].join("\n");
}

/** Strip a leading/trailing markdown code fence if the model wrapped its JSON. */
function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  // Drop the opening fence line (``` or ```json) and the closing fence.
  const withoutOpen = trimmed.replace(/^```[a-zA-Z]*\n?/, "");
  const withoutClose = withoutOpen.replace(/\n?```$/, "");
  return withoutClose.trim();
}

/** Extract the assistant message content from a chat-completions response body. */
export function extractContent(responseBody: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    throw new Error(`z.ai response was not valid JSON: ${responseBody.slice(0, 200)}`);
  }
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("z.ai response had no choices.");
  }
  const message = (choices[0] as { message?: { content?: unknown } }).message;
  const content = message?.content;
  if (typeof content !== "string") {
    throw new Error("z.ai response choice had no string content.");
  }
  return stripCodeFences(content);
}

/**
 * Create a z.ai / GLM-backed {@link LLMClient}. Reads the API key from
 * `options.apiKey` or `process.env.ZAI_API_KEY` (throws if neither is set — fail
 * fast rather than send an unauthenticated request). The returned client's
 * `complete` posts the system + user messages to the chat-completions endpoint
 * with JSON-mode structured output and returns the model's raw content string for
 * the brain to parse and validate.
 */
export function createZaiLLMClient(options: ZaiLLMClientOptions = {}): LLMClient {
  const apiKey = options.apiKey ?? process.env["ZAI_API_KEY"];
  if (apiKey === undefined || apiKey === "") {
    throw new Error(
      "z.ai API key missing: pass options.apiKey or set the ZAI_API_KEY environment variable.",
    );
  }
  const baseUrl = (
    options.baseUrl ??
    process.env["ZAI_BASE_URL"] ??
    DEFAULT_ZAI_BASE_URL
  ).replace(/\/$/, "");
  const model = options.model ?? process.env["ZAI_MODEL"] ?? DEFAULT_ZAI_MODEL;
  const temperature = options.temperature ?? 0.2;
  const fetchFn: FetchLike = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  if (fetchFn === undefined) {
    throw new Error("No fetch implementation available; pass options.fetchFn.");
  }

  return {
    async complete(request: LLMSceneRequest): Promise<string> {
      const messages: ChatMessage[] = [
        { role: "system", content: ZAI_SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(request.prompt, request.priorIssues) },
      ];
      const body = JSON.stringify({
        model,
        messages,
        temperature,
        response_format: { type: "json_object" },
      });

      const response = await fetchFn(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body,
      });

      const text = await response.text();
      if (!response.ok) {
        throw new Error(
          `z.ai request failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
        );
      }
      return extractContent(text);
    },
  };
}
