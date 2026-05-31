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
export * from "./assets/asset-loader.js";
export * from "./scene-diff/scene-diff.js";
export * from "./scene-repository/scene-repository.js";
export * from "./scene-publishing/publish-registry.js";
export * from "./review-diff/review-diff.js";
export * from "./room-snapshot/room-session.js";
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
