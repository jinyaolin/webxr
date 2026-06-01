import { describe, it, expect } from "vitest";
import {
  emptyQueue,
  dispatch,
  recordFor,
  allRecords,
  pending,
  pendingReviews,
  viewPending,
  decide,
  ReviewQueueBoard,
  type ReviewQueue,
} from "./review-queue.js";
import type { ReviewRecord } from "../review/review-workflow.js";
import type { Scene } from "../scene-schema/scene-schema.js";
import {
  emptyStore,
  createScene,
  saveVersion,
  type SceneStore,
} from "../scene-repository/scene-repository.js";

/** A minimal valid Layer 1 scene (Scene.version is always 1; repo revisions vary). */
function scene(sceneId: string, ...entityIds: readonly string[]): Scene {
  return {
    version: 1,
    sceneId,
    entities: entityIds.map((id, i) => ({
      id,
      model: `${id}.glb`,
      transform: { position: [i, 0, 0] },
    })),
  };
}

/** Build a store with project "alpha" at two revisions (r1 = [floor], r2 = [floor, wall]). */
function storeWithAlpha(): SceneStore {
  const created = createScene(emptyStore(), "alpha", scene("alpha", "floor"));
  if (!created.ok) throw new Error("setup: createScene failed");
  const saved = saveVersion(created.store, "alpha", scene("alpha", "floor", "wall"));
  if (!saved.ok) throw new Error("setup: saveVersion failed");
  return saved.store;
}

/**
 * Drive "alpha" to: approved at revision 1, then reopened + resubmitted at
 * revision 2 (pending). So reviewDiff compares repo r2 (head) vs r1 (base).
 */
function alphaPendingAtV2(): ReviewQueue {
  let q = emptyQueue();
  q = dispatch(q, "alpha", { type: "submit", validated: true }); // draft v1 → pending v1
  q = dispatch(q, "alpha", { type: "approve", reviewer: "rev" }); // → approved, approvedVersion 1
  q = dispatch(q, "alpha", { type: "edit" }); // approved → draft v2
  q = dispatch(q, "alpha", { type: "submit", validated: true }); // draft v2 → pending v2
  return q;
}

describe("review-queue — dispatch (multi-project orchestration of review-workflow)", () => {
  it("onboards an unknown script as a draft and submits it to pending", () => {
    let q = emptyQueue();
    q = dispatch(q, "alpha", { type: "submit", validated: true });
    const rec = recordFor(q, "alpha");
    expect(rec).toBeDefined();
    expect(rec!.status).toBe("pending");
    expect(rec!.version).toBe(1);
    expect(rec!.approvedVersion).toBeNull();
  });

  it("registers a fresh draft even when the first event no-ops on a draft", () => {
    // approve from draft is a workflow no-op, but the script becomes tracked.
    const q = dispatch(emptyQueue(), "beta", { type: "approve", reviewer: "r" });
    const rec = recordFor(q, "beta");
    expect(rec).toBeDefined();
    expect(rec!.status).toBe("draft");
  });

  it("preserves the queue reference when an existing record's reduce is a no-op", () => {
    const q1 = dispatch(emptyQueue(), "alpha", { type: "submit", validated: true });
    // submit again while pending → workflow no-op → same queue reference.
    const q2 = dispatch(q1, "alpha", { type: "submit", validated: true });
    expect(q2).toBe(q1);
  });

  it("rejects an unvalidated submit (validation gate) — stays a draft", () => {
    const q = dispatch(emptyQueue(), "alpha", { type: "submit", validated: false });
    expect(recordFor(q, "alpha")!.status).toBe("draft");
  });

  it("tracks multiple projects independently", () => {
    let q = emptyQueue();
    q = dispatch(q, "alpha", { type: "submit", validated: true });
    q = dispatch(q, "beta", { type: "submit", validated: true });
    q = dispatch(q, "beta", { type: "reject", reviewer: "r", reason: "no" });
    expect(recordFor(q, "alpha")!.status).toBe("pending");
    expect(recordFor(q, "beta")!.status).toBe("rejected");
  });

  it("bumps the version and resets to draft when an approved script is reopened", () => {
    const q = alphaPendingAtV2();
    const rec = recordFor(q, "alpha")!;
    expect(rec.version).toBe(2);
    expect(rec.status).toBe("pending");
    // The earlier approval stays the deployable artifact (edits don't auto-deploy).
    expect(rec.approvedVersion).toBe(1);
  });
});

describe("review-queue — listings (allRecords / pending)", () => {
  it("lists all tracked records sorted by scriptId", () => {
    let q = emptyQueue();
    q = dispatch(q, "gamma", { type: "submit", validated: true });
    q = dispatch(q, "alpha", { type: "submit", validated: true });
    q = dispatch(q, "beta", { type: "submit", validated: false }); // stays draft
    expect(allRecords(q).map((r) => r.scriptId)).toEqual(["alpha", "beta", "gamma"]);
  });

  it("includes only pending records in the worklist, sorted", () => {
    let q = emptyQueue();
    q = dispatch(q, "gamma", { type: "submit", validated: true }); // pending
    q = dispatch(q, "alpha", { type: "submit", validated: true }); // pending
    q = dispatch(q, "draftonly", { type: "edit" }); // stays draft
    q = dispatch(q, "alpha", { type: "approve", reviewer: "r" }); // approved (not pending)
    expect(pending(q).map((r) => r.scriptId)).toEqual(["gamma"]);
  });
});

describe("review-queue — pendingReviews (worklist + diff)", () => {
  it("attaches the base→head changeset for a pending revision vs the approved one", () => {
    const items = pendingReviews(alphaPendingAtV2(), storeWithAlpha());
    expect(items).toHaveLength(1);
    const { record, diff } = items[0]!;
    expect(record.scriptId).toBe("alpha");
    expect(diff.ok).toBe(true);
    if (!diff.ok) return;
    expect(diff.changeset.headVersion).toBe(2);
    expect(diff.changeset.baseVersion).toBe(1);
    expect(diff.changeset.hasChanges).toBe(true);
    // r1 = [floor], r2 = [floor, wall] ⇒ "wall" reads as added.
    expect(diff.changeset.diff.entities.added).toEqual(["wall"]);
  });

  it("diffs a never-approved pending revision against an empty baseline (all added)", () => {
    // Repo "beta" with a single revision; review record pending v1, never approved.
    const created = createScene(emptyStore(), "beta", scene("beta", "floor", "door"));
    if (!created.ok) throw new Error("setup");
    const q = dispatch(emptyQueue(), "beta", { type: "submit", validated: true });

    const items = pendingReviews(q, created.store);
    const { diff } = items[0]!;
    expect(diff.ok).toBe(true);
    if (!diff.ok) return;
    expect(diff.changeset.baseVersion).toBeNull();
    expect(diff.changeset.headVersion).toBe(1);
    expect(diff.changeset.diff.entities.added).toEqual(["floor", "door"]);
  });

  it("surfaces a typed error when the store can't produce the head revision", () => {
    // Repo "delta" has only revision 1, but the record claims it is at version 5.
    const created = createScene(emptyStore(), "delta", scene("delta", "floor"));
    if (!created.ok) throw new Error("setup");
    const handCrafted: ReviewQueue = {
      records: {
        delta: {
          scriptId: "delta",
          status: "pending",
          version: 5,
          approvedVersion: null,
          decision: null,
        },
      },
    };
    const { diff } = pendingReviews(handCrafted, created.store)[0]!;
    expect(diff.ok).toBe(false);
    if (diff.ok) return;
    expect(diff.error.code).toBe("head_version_missing");
  });

  it("surfaces a typed error when the approved baseline revision is missing", () => {
    const created = createScene(emptyStore(), "eps", scene("eps", "floor"));
    if (!created.ok) throw new Error("setup");
    const handCrafted: ReviewQueue = {
      records: {
        eps: {
          scriptId: "eps",
          status: "pending",
          version: 1,
          approvedVersion: 99, // repo has no revision 99
          decision: null,
        },
      },
    };
    const { diff } = pendingReviews(handCrafted, created.store)[0]!;
    expect(diff.ok).toBe(false);
    if (diff.ok) return;
    expect(diff.error.code).toBe("base_version_missing");
  });
});

describe("review-queue — viewPending (RBAC-gated worklist)", () => {
  it("lets a reviewer see the worklist", () => {
    const result = viewPending(alphaPendingAtV2(), storeWithAlpha(), "reviewer");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items.map((i) => i.record.scriptId)).toEqual(["alpha"]);
  });

  it("lets an admin (superuser) see the worklist", () => {
    expect(viewPending(alphaPendingAtV2(), storeWithAlpha(), "admin").ok).toBe(true);
  });

  it("forbids a designer (no review:view) and discloses nothing", () => {
    const result = viewPending(alphaPendingAtV2(), storeWithAlpha(), "designer");
    expect(result).toEqual({
      ok: false,
      reason: "forbidden",
      role: "designer",
      permission: "review:view",
    });
  });

  it("forbids a player", () => {
    expect(viewPending(emptyQueue(), emptyStore(), "player").ok).toBe(false);
  });
});

describe("review-queue — decide (RBAC-gated reviewer decision)", () => {
  it("lets a reviewer approve a pending script (sets approvedVersion to the head)", () => {
    const result = decide(alphaPendingAtV2(), "alpha", "reviewer", {
      outcome: "approve",
      reviewer: "rev",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.status).toBe("approved");
    expect(result.record.approvedVersion).toBe(2);
    expect(result.record.decision).toEqual({
      outcome: "approved",
      reviewer: "rev",
      version: 2,
    });
  });

  it("lets a reviewer reject without touching the prior approved version", () => {
    const result = decide(alphaPendingAtV2(), "alpha", "reviewer", {
      outcome: "reject",
      reviewer: "rev",
      reason: "off-brief",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record.status).toBe("rejected");
    expect(result.record.approvedVersion).toBe(1); // unchanged
  });

  it("forbids a designer from approving (separation of duties)", () => {
    const result = decide(alphaPendingAtV2(), "alpha", "designer", {
      outcome: "approve",
      reviewer: "sneaky",
    });
    expect(result).toEqual({
      ok: false,
      reason: "forbidden",
      role: "designer",
      permission: "review:approve",
    });
  });

  it("forbids a player from rejecting (names review:reject)", () => {
    const result = decide(alphaPendingAtV2(), "alpha", "player", {
      outcome: "reject",
      reviewer: "p",
      reason: "x",
    });
    expect(result).toEqual({
      ok: false,
      reason: "forbidden",
      role: "player",
      permission: "review:reject",
    });
  });

  it("returns not_pending for an untracked script", () => {
    const result = decide(emptyQueue(), "ghost", "reviewer", {
      outcome: "approve",
      reviewer: "r",
    });
    expect(result).toEqual({ ok: false, reason: "not_pending", scriptId: "ghost" });
  });

  it("returns not_pending for a script that isn't awaiting a decision", () => {
    // Draft (submitted-but-invalid) is not pending.
    const q = dispatch(emptyQueue(), "zeta", { type: "submit", validated: false });
    const result = decide(q, "zeta", "reviewer", { outcome: "approve", reviewer: "r" });
    expect(result).toEqual({ ok: false, reason: "not_pending", scriptId: "zeta" });
  });

  it("checks the RBAC gate before the pending check (forbidden beats not_pending)", () => {
    // Untracked script + forbidden role → forbidden takes precedence.
    const result = decide(emptyQueue(), "ghost", "designer", {
      outcome: "approve",
      reviewer: "r",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("forbidden");
  });
});

describe("review-queue — ReviewQueueBoard (stateful façade)", () => {
  it("threads state across dispatch and exposes records", () => {
    const board = new ReviewQueueBoard();
    board.dispatch("alpha", { type: "submit", validated: true });
    expect(board.recordFor("alpha")!.status).toBe("pending");
    expect(board.pending().map((r) => r.scriptId)).toEqual(["alpha"]);
  });

  it("applies a successful decide and swaps in the new queue", () => {
    const board = new ReviewQueueBoard(alphaPendingAtV2());
    const before = board.state;
    const result = board.decide("alpha", "reviewer", { outcome: "approve", reviewer: "rev" });
    expect(result.ok).toBe(true);
    expect(board.state).not.toBe(before);
    expect(board.recordFor("alpha")!.status).toBe("approved");
  });

  it("does not mutate state on a forbidden decide", () => {
    const board = new ReviewQueueBoard(alphaPendingAtV2());
    const before = board.state;
    const result = board.decide("alpha", "designer", { outcome: "approve", reviewer: "x" });
    expect(result.ok).toBe(false);
    expect(board.state).toBe(before);
    expect(board.recordFor("alpha")!.status).toBe("pending");
  });

  it("exposes the un-gated worklist + diff through the façade", () => {
    const board = new ReviewQueueBoard(alphaPendingAtV2());
    const items = board.pendingReviews(storeWithAlpha());
    expect(items).toHaveLength(1);
    expect(items[0]!.diff.ok).toBe(true);
  });

  it("exposes the RBAC-gated worklist through the façade", () => {
    const board = new ReviewQueueBoard(alphaPendingAtV2());
    const result = board.viewPending(storeWithAlpha(), "reviewer");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.items[0]!.diff.ok).toBe(true);
  });
});
