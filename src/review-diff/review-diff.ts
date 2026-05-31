import type { Scene } from "../scene-schema/scene-schema.js";
import type { SceneStore } from "../scene-repository/scene-repository.js";
import { getVersion } from "../scene-repository/scene-repository.js";
import type { ReviewRecord } from "../review/review-workflow.js";
import { diffScenes, hasChanges } from "../scene-diff/scene-diff.js";
import type { SceneDiff } from "../scene-diff/scene-diff.js";

/**
 * Review changeset — the FR-R 審核重點呈現 companion that auto-attaches a structured
 * "what changed this revision" diff whenever a script is presented for review. It
 * is the connective tissue between three modules that until now sat side by side:
 *
 *   - `scene-repository` — the append-only, versioned *content* of a project.
 *   - `review-workflow`  — the review *record* (which revision is under review,
 *                          and which, if any, is the last approved one).
 *   - `scene-diff`       — the structured per-entity/field delta between two scenes.
 *
 * A reviewer deciding whether to approve a revision shouldn't re-read the whole
 * JSON: they want to see exactly what moved *relative to what is already live*.
 * So this resolves two revisions out of the repository and diffs them:
 *
 *   - **head** = the revision under review (`record.version`).
 *   - **base** = the last APPROVED revision (`record.approvedVersion`) — the
 *     content currently deployable to players. Measuring against the approved
 *     baseline (not merely `head - 1`) is what makes the diff "the change you are
 *     being asked to sign off", even when intervening revisions were rejected.
 *
 * When nothing has been approved yet (`approvedVersion === null`), the baseline is
 * an empty scene, so the whole thing reads as newly added — the reviewer is
 * approving everything for the first time. When head === base (a freshly approved
 * record with no later edits) the diff is empty, i.e. "no changes since approval".
 *
 * Same seam philosophy as the rest of the codebase: a pure, deterministic,
 * clock-free function at test pyramid tier T1 (§5.2) — no I/O, no persistence. It
 * deliberately keeps the three modules decoupled (`scene-repository` itself does
 * not import `scene-diff`); this is the one place where they are joined for the
 * review surface, the authoring-side mirror of `scene-publishing`'s deploy gate.
 *
 * Review version numbers are assumed to key the same per-project revisions the
 * repository stores (the same assumption `scene-publishing` makes when it
 * dereferences `approvedVersion`). A version the repository can't produce is
 * reported as a typed error rather than silently diffed against nothing.
 */

/** The structured diff a reviewer sees for the revision under review. */
export interface ReviewChangeset {
  scriptId: string;
  /** The revision under review — `record.version`. */
  headVersion: number;
  /** The approved baseline compared against, or null if nothing is approved yet. */
  baseVersion: number | null;
  /** Structured base→head diff. With no approved baseline, every entity reads as added. */
  diff: SceneDiff;
  /** Whether the diff records any change at all (false ⇒ identical to the approved revision). */
  hasChanges: boolean;
}

/** Why a review diff could not be produced (the repository and record disagree). */
export type ReviewDiffError =
  /** `record.version` points at a revision the repository doesn't have. */
  | { code: "head_version_missing"; scriptId: string; version: number }
  /** `record.approvedVersion` points at a revision the repository doesn't have. */
  | { code: "base_version_missing"; scriptId: string; version: number };

export type ReviewDiffResult =
  | { ok: true; changeset: ReviewChangeset }
  | { ok: false; error: ReviewDiffError };

/** An empty baseline scene for a never-approved project (everything reads as added). */
function emptyBaseline(sceneId: string): Scene {
  // Same sceneId as head so an all-new scene doesn't report a spurious rename.
  return { version: 1, sceneId, entities: [] };
}

/**
 * Produce the review changeset for a script: the structured diff of the revision
 * under review against the last approved revision (or an empty baseline if none).
 * Returns a typed error if either revision is absent from the repository.
 */
export function reviewDiff(store: SceneStore, record: ReviewRecord): ReviewDiffResult {
  const { scriptId } = record;

  const head = getVersion(store, scriptId, record.version);
  if (head === undefined) {
    return { ok: false, error: { code: "head_version_missing", scriptId, version: record.version } };
  }

  const baseVersion = record.approvedVersion;
  let baseScene: Scene;
  if (baseVersion === null) {
    baseScene = emptyBaseline(head.scene.sceneId);
  } else {
    const base = getVersion(store, scriptId, baseVersion);
    if (base === undefined) {
      return { ok: false, error: { code: "base_version_missing", scriptId, version: baseVersion } };
    }
    baseScene = base.scene;
  }

  const diff = diffScenes(baseScene, head.scene);
  return {
    ok: true,
    changeset: {
      scriptId,
      headVersion: record.version,
      baseVersion,
      diff,
      hasChanges: hasChanges(diff),
    },
  };
}
