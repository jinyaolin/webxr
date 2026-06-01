import type {
  ReviewRecord,
  ReviewEvent,
} from "../review/review-workflow.js";
import { reduce, initialReviewRecord } from "../review/review-workflow.js";
import type { SceneStore } from "../scene-repository/scene-repository.js";
import { reviewDiff } from "../review-diff/review-diff.js";
import type { ReviewDiffResult } from "../review-diff/review-diff.js";
import { authorize } from "../rbac/rbac-policy.js";
import type { Role, Permission } from "../rbac/rbac-policy.js";

/**
 * Review queue — the pure brain that orchestrates `review-workflow` across MANY
 * scene projects at once (FR-R「審核重點呈現」, spec §3.2.1; Phase 3 審核佇列).
 *
 * `review-workflow` is a state machine over *one* script's `ReviewRecord`. This
 * module is the multi-project façade over it: it tracks a record per scriptId,
 * drives each through the same `reduce`, and answers the one question a reviewer
 * actually has — "what is waiting for me, and what did each pending submission
 * change relative to what is already live?" To answer the second half it pairs
 * every pending record with its {@link reviewDiff} (the authoring-side "淨改了什麼"
 * changeset), so the reviewer never re-reads a whole scene JSON.
 *
 * It stitches together four modules that until now sat side by side, each tested
 * in isolation but never connected for the review surface:
 *   - `review-workflow`  — the per-script lifecycle (draft → pending → approved |
 *                          rejected) and its two safety invariants.
 *   - `review-diff`      — the structured base→head delta of a pending revision
 *                          vs the last approved one.
 *   - `scene-repository` — the versioned content the diff dereferences.
 *   - `rbac-policy`      — the access gate: only a role holding the matching
 *                          `review:*` permission may view the queue or decide.
 *
 * Same seam philosophy as the rest of the repo: pure, deterministic, clock-free,
 * no-I/O (§5.2 T1). The queue value is a plain immutable map; every mutation
 * returns a new value (same-ref preserved on no-ops). A real backend wires its
 * PostgreSQL review table + scene store into these functions; nothing here
 * touches a database. It deliberately keeps the upstream modules decoupled — this
 * is the one place they are joined for the reviewer's queue.
 *
 * Separation of duties is enforced at the boundary by consulting `rbac-policy`:
 * `viewPending` requires `review:view`, an approve decision requires
 * `review:approve`, a reject requires `review:reject`. A designer (who can author
 * but holds no `review:*` permission) is structurally unable to approve around
 * the gate — the guard returns a typed `forbidden`, never silently applies.
 */

/** The whole queue: one review record per scriptId (the repository project key). */
export interface ReviewQueue {
  /** Review records keyed by scriptId. */
  records: Record<string, ReviewRecord>;
}

/** An empty queue, tracking no scripts. */
export function emptyQueue(): ReviewQueue {
  return { records: {} };
}

/**
 * Apply a `review-workflow` event to one script's record, returning a new queue.
 * If the script isn't tracked yet, it is onboarded as a fresh draft first (so the
 * first event — typically `submit` — has a record to act on). Preserves the queue
 * reference when an *existing* record's reduce is a no-op (e.g. approving a script
 * that isn't pending), matching the same-ref discipline of the sibling reducers.
 */
export function dispatch(
  queue: ReviewQueue,
  scriptId: string,
  event: ReviewEvent,
): ReviewQueue {
  const existing = queue.records[scriptId];
  const current = existing ?? initialReviewRecord(scriptId);
  const next = reduce(current, event);
  // Truly unchanged only when the record already existed and reduce no-oped.
  // (A brand-new draft whose first event no-ops still gets registered.)
  if (next === existing) return queue;
  return { records: { ...queue.records, [scriptId]: next } };
}

/** The tracked record for a script, or `undefined` if it isn't in the queue. */
export function recordFor(queue: ReviewQueue, scriptId: string): ReviewRecord | undefined {
  return queue.records[scriptId];
}

/** Every tracked record, sorted by scriptId for a stable, deterministic listing. */
export function allRecords(queue: ReviewQueue): ReviewRecord[] {
  return Object.values(queue.records).sort(byScriptId);
}

/**
 * The records awaiting a reviewer decision (status === "pending"), sorted by
 * scriptId. Drafts (not yet submitted) and already-decided records are excluded.
 */
export function pending(queue: ReviewQueue): ReviewRecord[] {
  return allRecords(queue).filter((r) => r.status === "pending");
}

function byScriptId(a: ReviewRecord, b: ReviewRecord): number {
  return a.scriptId < b.scriptId ? -1 : a.scriptId > b.scriptId ? 1 : 0;
}

/**
 * A pending record paired with its review changeset. The `diff` reuses
 * `review-diff`'s typed Result, so a repository inconsistency (the submitted or
 * approved revision missing from the store) surfaces as a typed error rather than
 * being silently dropped from the reviewer's view.
 */
export interface PendingReview {
  record: ReviewRecord;
  /** The base→head changeset, or a typed error if the store can't produce it. */
  diff: ReviewDiffResult;
}

/**
 * The reviewer's worklist: every pending record annotated with its review-diff
 * against the last approved revision (an empty baseline if never approved). This
 * is the headline query — it is what a reviewer opens to decide.
 */
export function pendingReviews(queue: ReviewQueue, store: SceneStore): PendingReview[] {
  return pending(queue).map((record) => ({ record, diff: reviewDiff(store, record) }));
}

/** A guard denial naming the role/permission, mirroring rbac-policy's shape. */
export type QueueForbidden = {
  ok: false;
  reason: "forbidden";
  role: Role;
  permission: Permission;
};

/** Result of the RBAC-gated {@link viewPending}. */
export type ViewPendingResult =
  | { ok: true; items: PendingReview[] }
  | QueueForbidden;

/**
 * View the pending worklist, gated by `review:view`. A role without the
 * permission (designer, player) gets a typed `forbidden` — the queue's contents
 * are never disclosed to a non-reviewer. admin passes as a superuser.
 */
export function viewPending(
  queue: ReviewQueue,
  store: SceneStore,
  role: Role,
): ViewPendingResult {
  const auth = authorize(role, "review:view");
  if (!auth.ok) return auth;
  return { ok: true, items: pendingReviews(queue, store) };
}

/** A reviewer's decision on a pending script. */
export type ReviewDecisionInput =
  | { outcome: "approve"; reviewer: string }
  | { outcome: "reject"; reviewer: string; reason: string };

/** Result of the RBAC-gated {@link decide}. */
export type DecideResult =
  | { ok: true; queue: ReviewQueue; record: ReviewRecord }
  | QueueForbidden
  | { ok: false; reason: "not_pending"; scriptId: string };

/**
 * Apply a reviewer decision to a script, gated by `review:approve` /
 * `review:reject` (chosen by the decision's outcome). Two distinct failure modes,
 * both typed:
 *   - `forbidden`   — the role lacks the matching `review:*` permission (the
 *                     separation-of-duties gate; a designer can never approve).
 *   - `not_pending` — the script isn't tracked, or isn't awaiting a decision.
 * On success the decision is applied via `review-workflow` and the new queue +
 * resulting record are returned.
 */
export function decide(
  queue: ReviewQueue,
  scriptId: string,
  role: Role,
  input: ReviewDecisionInput,
): DecideResult {
  const permission: Permission =
    input.outcome === "approve" ? "review:approve" : "review:reject";
  const auth = authorize(role, permission);
  if (!auth.ok) return auth;

  const current = queue.records[scriptId];
  if (current === undefined || current.status !== "pending") {
    return { ok: false, reason: "not_pending", scriptId };
  }

  const event: ReviewEvent =
    input.outcome === "approve"
      ? { type: "approve", reviewer: input.reviewer }
      : { type: "reject", reviewer: input.reviewer, reason: input.reason };
  const next = dispatch(queue, scriptId, event);
  // Guaranteed to transition: approve/reject from `pending` always applies.
  return { ok: true, queue: next, record: next.records[scriptId]! };
}

/**
 * Stateful façade over the pure functions for ergonomic server use — holds the
 * current queue and swaps it in on each successful mutation. Mirrors
 * `ReviewWorkflow` / `SceneRepository`'s style.
 */
export class ReviewQueueBoard {
  private queue: ReviewQueue;

  constructor(queue: ReviewQueue = emptyQueue()) {
    this.queue = queue;
  }

  get state(): ReviewQueue {
    return this.queue;
  }

  /** Apply a workflow event to one script (un-gated; authoring events are gated upstream). */
  dispatch(scriptId: string, event: ReviewEvent): ReviewRecord {
    this.queue = dispatch(this.queue, scriptId, event);
    // dispatch always ensures a record exists for scriptId.
    return this.queue.records[scriptId]!;
  }

  recordFor(scriptId: string): ReviewRecord | undefined {
    return recordFor(this.queue, scriptId);
  }

  pending(): ReviewRecord[] {
    return pending(this.queue);
  }

  pendingReviews(store: SceneStore): PendingReview[] {
    return pendingReviews(this.queue, store);
  }

  viewPending(store: SceneStore, role: Role): ViewPendingResult {
    return viewPending(this.queue, store, role);
  }

  /** RBAC-gated decision; swaps in the new queue only on success. */
  decide(scriptId: string, role: Role, input: ReviewDecisionInput): DecideResult {
    const result = decide(this.queue, scriptId, role, input);
    if (result.ok) this.queue = result.queue;
    return result;
  }
}
