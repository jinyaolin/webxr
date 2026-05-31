import { describe, it, expect } from "vitest";
import {
  reduce,
  initialReviewRecord,
  canDeploy,
  deployableVersion,
  ReviewWorkflow,
  type ReviewRecord,
} from "./review-workflow.js";

describe("initialReviewRecord", () => {
  it("starts as an undeployable draft at revision 1", () => {
    expect(initialReviewRecord("s1")).toEqual({
      scriptId: "s1",
      status: "draft",
      version: 1,
      approvedVersion: null,
      decision: null,
    });
    expect(canDeploy(initialReviewRecord("s1"))).toBe(false);
    expect(deployableVersion(initialReviewRecord("s1"))).toBeNull();
  });
});

describe("reduce — submit", () => {
  it("moves a validated draft into review", () => {
    const result = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    expect(result.status).toBe("pending");
    expect(result.version).toBe(1);
  });

  it("refuses to submit an unvalidated draft", () => {
    const draft = initialReviewRecord("s1");
    const result = reduce(draft, { type: "submit", validated: false });
    expect(result).toBe(draft);
  });

  it("refuses to submit when not in draft", () => {
    const pending = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    const result = reduce(pending, { type: "submit", validated: true });
    expect(result).toBe(pending);
  });
});

describe("reduce — edit", () => {
  it("is a no-op while already an open draft", () => {
    const draft = initialReviewRecord("s1");
    expect(reduce(draft, { type: "edit" })).toBe(draft);
  });

  it("reopens a pending review as a new higher revision", () => {
    const pending = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    const result = reduce(pending, { type: "edit" });
    expect(result.status).toBe("draft");
    expect(result.version).toBe(2);
    expect(result.decision).toBeNull();
  });

  it("clears the prior decision when reopening", () => {
    const pending = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    const rejected = reduce(pending, { type: "reject", reviewer: "r1", reason: "no" });
    expect(rejected.decision).not.toBeNull();
    const reopened = reduce(rejected, { type: "edit" });
    expect(reopened.decision).toBeNull();
    expect(reopened.version).toBe(2);
  });
});

describe("reduce — approve", () => {
  it("approves a pending revision and records it as deployable", () => {
    const pending = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    const result = reduce(pending, { type: "approve", reviewer: "r1" });
    expect(result.status).toBe("approved");
    expect(result.approvedVersion).toBe(1);
    expect(result.decision).toEqual({ outcome: "approved", reviewer: "r1", version: 1 });
    expect(canDeploy(result)).toBe(true);
    expect(deployableVersion(result)).toBe(1);
  });

  it("ignores approval when not pending", () => {
    const draft = initialReviewRecord("s1");
    expect(reduce(draft, { type: "approve", reviewer: "r1" })).toBe(draft);
  });
});

describe("reduce — reject", () => {
  it("rejects a pending revision with a reason", () => {
    const pending = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    const result = reduce(pending, { type: "reject", reviewer: "r1", reason: "too many tris" });
    expect(result.status).toBe("rejected");
    expect(result.decision).toEqual({
      outcome: "rejected",
      reviewer: "r1",
      reason: "too many tris",
      version: 1,
    });
  });

  it("ignores rejection when not pending", () => {
    const draft = initialReviewRecord("s1");
    expect(reduce(draft, { type: "reject", reviewer: "r1", reason: "no" })).toBe(draft);
  });
});

describe("safety: edits never auto-deploy", () => {
  function approvedV1(): ReviewRecord {
    const pending = reduce(initialReviewRecord("s1"), { type: "submit", validated: true });
    return reduce(pending, { type: "approve", reviewer: "r1" });
  }

  it("keeps the approved revision deployable after a post-approval edit", () => {
    const edited = reduce(approvedV1(), { type: "edit" });
    expect(edited.status).toBe("draft");
    expect(edited.version).toBe(2);
    // v1 is still the deployable artifact; the unreviewed v2 draft is not.
    expect(edited.approvedVersion).toBe(1);
    expect(canDeploy(edited)).toBe(true);
    expect(deployableVersion(edited)).toBe(1);
  });

  it("keeps the prior approved revision deployable when a newer one is rejected", () => {
    const editedPending = reduce(
      reduce(approvedV1(), { type: "edit" }),
      { type: "submit", validated: true },
    );
    const rejected = reduce(editedPending, { type: "reject", reviewer: "r2", reason: "regression" });
    expect(rejected.status).toBe("rejected");
    expect(rejected.approvedVersion).toBe(1);
    expect(deployableVersion(rejected)).toBe(1);
  });

  it("advances the deployable revision once the new one is re-approved", () => {
    const editedPending = reduce(
      reduce(approvedV1(), { type: "edit" }),
      { type: "submit", validated: true },
    );
    const reApproved = reduce(editedPending, { type: "approve", reviewer: "r2" });
    expect(reApproved.approvedVersion).toBe(2);
    expect(deployableVersion(reApproved)).toBe(2);
  });
});

describe("ReviewWorkflow façade", () => {
  it("runs a full submit -> approve -> deployable cycle", () => {
    const wf = new ReviewWorkflow("s1");
    expect(wf.canDeploy).toBe(false);
    expect(wf.deployableVersion).toBeNull();

    wf.dispatch({ type: "submit", validated: true });
    expect(wf.state.status).toBe("pending");

    const approved = wf.dispatch({ type: "approve", reviewer: "r1" });
    expect(approved.status).toBe("approved");
    expect(wf.canDeploy).toBe(true);
    expect(wf.deployableVersion).toBe(1);
  });

  it("exposes the current record via state", () => {
    const wf = new ReviewWorkflow("s2");
    expect(wf.state).toEqual(initialReviewRecord("s2"));
  });
});
