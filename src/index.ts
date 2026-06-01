export * from "./scene-schema/scene-schema.js";
export * from "./validation/validate-scene.js";
export * from "./interpreter/interpret.js";
export * from "./script-primitives/script-primitives.js";
export * from "./sandbox/sandbox.js";
export * from "./interaction/gaze-tracker.js";
export * from "./runtime/fake-scene-runtime.js";
export * from "./scene-sync/scene-switch-coordinator.js";
export * from "./asset-budget/asset-budget.js";
export * from "./assets/asset-pipeline.js";
export * from "./assets/asset-variants.js";
export * from "./assets/asset-loader.js";
export * from "./scene-diff/scene-diff.js";
export * from "./scene-repository/scene-repository.js";
export * from "./scene-publishing/publish-registry.js";
export * from "./review-diff/review-diff.js";
export * from "./room-snapshot/room-session.js";
// Pure AI-proxy orchestration brain (Phase 3: 自然語言 → 已驗證 Layer 1 腳本). The
// LLM call is I/O behind the injected `LLMClient`; the real z.ai/GLM adapter
// (reads its key from env, does the HTTP round-trip) lives OUTSIDE the barrel,
// same as the `ws` / Babylon adapters.
export * from "./ai-proxy/ai-proxy.js";
// Pure RBAC policy brain (Phase 3: role × action permission matrix + guard,
// FR-S7). The review queue and Phase 4 審核分流 consult it. Authentication (who
// you are) is I/O behind a transport-side adapter that validates the role claim
// with RoleSchema, then hands a typed Role here — same seam as everywhere else.
export * from "./rbac/rbac-policy.js";
// Pure review-queue brain (Phase 3: multi-project orchestration of
// review-workflow). Surfaces the pending worklist with each submission's
// review-diff ("淨改了什麼") and gates view/approve/reject on RBAC's review:*
// permissions. Pure/T1; a real DB-backed review table consumes these functions.
export * from "./review-queue/review-queue.js";
// Pure structured-logging contract (Logger / NULL_LOGGER / MemoryLogger). The
// concrete pino sink (pino-logger.ts) does real I/O and pulls `pino`, so it is
// deliberately NOT re-exported — wire it in at a transport entrypoint instead.
export * from "./observability/logger.js";
// Pure room-server brain only; the `ws` transport (websocket-room-server.ts) is
// deliberately NOT re-exported so headless/browser consumers don't pull in `ws`.
export * from "./server/room-server-logic.js";
// Pure client brain only; the `ws` transport (websocket-room-client.ts) is kept
// out for the same reason.
export * from "./client/room-client-logic.js";
// Pure multi-room routing brain (Phase 2). Routes (roomId, …) to per-room
// `RoomServerLogic` instances and owns lobby phase + room lifecycle; the
// multi-room transport / Colyseus adapter that consumes it is a LATER thin layer.
export * from "./room-registry/room-registry.js";
// `reduce` is aliased to avoid clashing with scene-sync's reducer of the same name.
export {
  reduce as reduceReview,
  initialReviewRecord,
  canDeploy,
  deployableVersion,
  ReviewWorkflow,
} from "./review/review-workflow.js";
export type {
  ReviewStatus,
  ReviewDecision,
  ReviewRecord,
  ReviewEvent,
} from "./review/review-workflow.js";
