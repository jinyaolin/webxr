/**
 * Script review/approval lifecycle (FR-R1/R2/R3, 必守原則「核可後腳本始可下發」).
 *
 * A scene script can only be deployed to players after a reviewer approves it.
 * This models that gate as a pure state machine over a single script's review
 * record — same headless, deterministic style as the scene-switch coordinator
 * (§5.2 tier T1), with no clock or I/O.
 *
 * Lifecycle: draft → (submit) → pending → (approve | reject) → approved | rejected.
 *
 * Two safety properties make this worth more than a status enum:
 *   1. **Validation gate** — a draft can only be submitted for review if it
 *      passed schema/whitelist validation (the `validated` flag, fed from
 *      `validateSceneScript`). Unvalidated content never enters review (§3.2.1,
 *      安全 NFR「未驗證內容不得上線」).
 *   2. **Edits don't auto-deploy** — `approvedVersion` tracks the last approved
 *      revision, which stays the deployable artifact even after the designer
 *      reopens the script for edits. A post-approval edit creates a new, higher
 *      revision that is NOT deployable until it is itself re-approved. So an
 *      approved-then-edited script can never leak unreviewed changes to players.
 */

export type ReviewStatus = "draft" | "pending" | "approved" | "rejected";

export type ReviewDecision =
  | { outcome: "approved"; reviewer: string; version: number }
  | { outcome: "rejected"; reviewer: string; reason: string; version: number };

export interface ReviewRecord {
  scriptId: string;
  status: ReviewStatus;
  /** Identity of the current revision (see `edit` for when it increments). */
  version: number;
  /** Last approved revision — the deployable artifact, or null if never approved. */
  approvedVersion: number | null;
  /** Outcome of the most recent decision on the current revision, else null. */
  decision: ReviewDecision | null;
}

export type ReviewEvent =
  | { type: "edit" }
  | { type: "submit"; validated: boolean }
  | { type: "approve"; reviewer: string }
  | { type: "reject"; reviewer: string; reason: string };

export function initialReviewRecord(scriptId: string): ReviewRecord {
  return {
    scriptId,
    status: "draft",
    version: 1,
    approvedVersion: null,
    decision: null,
  };
}

export function reduce(record: ReviewRecord, event: ReviewEvent): ReviewRecord {
  switch (event.type) {
    case "edit": {
      // Already an open draft → the current revision is still the working copy;
      // nothing to advance (we don't model content here). Reopening a reviewed
      // revision (pending/approved/rejected) starts a fresh, higher revision.
      if (record.status === "draft") return record;
      return {
        ...record,
        status: "draft",
        version: record.version + 1,
        decision: null,
      };
    }

    case "submit": {
      if (record.status !== "draft") return record;
      // Validation gate: unvalidated scripts may not enter review.
      if (!event.validated) return record;
      return { ...record, status: "pending" };
    }

    case "approve": {
      if (record.status !== "pending") return record;
      return {
        ...record,
        status: "approved",
        approvedVersion: record.version,
        decision: { outcome: "approved", reviewer: event.reviewer, version: record.version },
      };
    }

    case "reject": {
      if (record.status !== "pending") return record;
      // approvedVersion is untouched: a previously approved revision stays
      // deployable even though this newer one was rejected.
      return {
        ...record,
        status: "rejected",
        decision: {
          outcome: "rejected",
          reviewer: event.reviewer,
          reason: event.reason,
          version: record.version,
        },
      };
    }
  }
}

/** A script is deployable iff some revision has been approved. */
export function canDeploy(record: ReviewRecord): boolean {
  return record.approvedVersion !== null;
}

/** The revision that would be deployed, or null if none is approved yet. */
export function deployableVersion(record: ReviewRecord): number | null {
  return record.approvedVersion;
}

/** Stateful façade over `reduce` for ergonomic per-script server use. */
export class ReviewWorkflow {
  private record: ReviewRecord;

  constructor(scriptId: string) {
    this.record = initialReviewRecord(scriptId);
  }

  get state(): ReviewRecord {
    return this.record;
  }

  dispatch(event: ReviewEvent): ReviewRecord {
    this.record = reduce(this.record, event);
    return this.record;
  }

  get canDeploy(): boolean {
    return canDeploy(this.record);
  }

  get deployableVersion(): number | null {
    return deployableVersion(this.record);
  }
}
