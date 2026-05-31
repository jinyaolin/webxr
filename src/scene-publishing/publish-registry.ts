import type { Scene } from "../scene-schema/scene-schema.js";
import type { SceneStore } from "../scene-repository/scene-repository.js";
import { getVersion } from "../scene-repository/scene-repository.js";
import type { ReviewRecord } from "../review/review-workflow.js";
import { deployableVersion } from "../review/review-workflow.js";
import { validateSceneScript } from "../validation/validate-scene.js";
import type { ValidationIssue } from "../validation/validate-scene.js";

/**
 * Scene publishing — the deploy gate that enforces 必守原則「核可後腳本始可下發」
 * (FR-R*, FR-S2, spec §3.2.1) at the boundary where authored content becomes
 * playable. It is the connective tissue between three modules that until now only
 * existed side by side:
 *
 *   - `scene-repository` — the append-only, versioned *content* of a project.
 *   - `review-workflow`  — the approval *status* of a project (which revision, if
 *                          any, a reviewer has signed off).
 *   - `validation`       — the schema + semantic gate every deployable scene must
 *                          pass (未驗證內容不得上線).
 *
 * Each was proven headlessly in isolation; none of them, alone, can answer the
 * one question the deploy path actually needs: *"what is the approved, valid
 * Scene content for project X — and may I serve it to players at all?"* This
 * module answers exactly that, as a pure read-model over a (store, reviews) pair,
 * and builds a deploy-only catalog that **structurally cannot contain unapproved
 * content** — the room/client `SceneCatalog` (id → content) is meant to be fed
 * from here, so an un-reviewed scene is simply absent rather than gated by a flag
 * someone could forget to check.
 *
 * Same seam philosophy as the rest of the codebase: a pure, deterministic,
 * clock-free value at test pyramid tier T1 (§5.2). No I/O, no persistence — the
 * real backend wires a PostgreSQL-backed store + a reviews table into these
 * functions; nothing here touches a database.
 *
 * Three safety properties make this worth more than a join:
 *   1. **Approval gate.** The catalog includes a project only when some revision
 *      is approved (`approvedVersion !== null`). Drafts, pending, and rejected
 *      projects are structurally absent from the deploy surface.
 *   2. **Approved content, not latest.** It resolves the *approved revision's*
 *      content via `getVersion(store, id, approvedVersion)`, never `getLatest`.
 *      So a project edited past its approval still deploys the OLDER approved
 *      content. This realizes `review-workflow`'s "edits don't auto-deploy"
 *      invariant at the *content* level — the review record only ever tracked a
 *      version number; here that number is dereferenced to the actual Scene.
 *   3. **Final validation gate.** The resolved content is re-run through
 *      `validateSceneScript` before it is allowed out — the last line before
 *      content reaches players literally enforces 未驗證內容不得上線. Anything that
 *      fails is withheld with the offending issues, never silently shipped.
 *
 * A resolved scene is the re-validated copy the final gate produces (Zod's parse
 * yields a fresh object), so it does NOT alias the stored revision — the deploy
 * surface hands out content that cannot retroactively mutate the repository, the
 * same snapshot discipline `scene-repository` applies on write.
 */

/** Approval status per project, keyed by the SAME id `scene-repository` uses. */
export type ReviewMap = Record<string, ReviewRecord>;

/** Why a project is not deployable (typed, so callers branch — not exceptions). */
export type DeployBlock =
  /** No such project in the repository. */
  | { reason: "not_found" }
  /** The project exists but has never entered review (no review record). */
  | { reason: "no_review" }
  /** A review record exists but no revision has been approved yet. */
  | { reason: "not_approved" }
  /** Approval points at a revision the repository doesn't have (out of sync). */
  | { reason: "approved_version_missing"; version: number }
  /** The approved content failed the final validation gate. */
  | { reason: "invalid"; version: number; issues: ValidationIssue[] };

/** The deploy gate's verdict for one project. */
export type DeployResolution =
  | { ok: true; projectId: string; version: number; scene: Scene }
  | { ok: false; projectId: string; block: DeployBlock };

/**
 * Why a project is absent from the deploy catalog. Either a per-project
 * {@link DeployBlock} (it didn't resolve), or — when it *did* resolve but lost a
 * runtime-sceneId race to an earlier project — a `scene_id_conflict`. The latter
 * can only arise during catalog assembly (it needs the other projects' resolved
 * sceneIds), so it is never produced by {@link resolveDeployable}, only here.
 */
export type CatalogExclusion =
  | DeployBlock
  | { reason: "scene_id_conflict"; sceneId: string; claimedBy: string };

/** One project withheld from the deploy catalog, with the reason. */
export interface ExcludedProject {
  projectId: string;
  block: CatalogExclusion;
}

/** The deploy surface: only approved, valid scenes — plus an audit of what was withheld. */
export interface DeployCatalog {
  /**
   * Deployable Scene content keyed by the approved scene's **runtime sceneId** —
   * the id the room/client actually load by (`loadScene` targets, `currentScene`,
   * the client `SceneCatalog`), NOT the authoring project id. A project's id and
   * its scene's `sceneId` are independent (a project may rename its scene across
   * versions), so the deploy surface must speak the runtime identity to feed a
   * `SceneCatalog` and to answer the room's `canDeploy(sceneId)` gate correctly.
   */
  catalog: Record<string, Scene>;
  /** Every project NOT in `catalog`, with why (drafts, unapproved, invalid, sceneId-clash…). */
  excluded: ExcludedProject[];
}

/**
 * The single authoritative answer for one project: the approved + valid Scene to
 * deploy, or a typed reason it may not be. See the three safety properties above.
 */
export function resolveDeployable(
  store: SceneStore,
  reviews: ReviewMap,
  projectId: string,
): DeployResolution {
  const fail = (block: DeployBlock): DeployResolution => ({ ok: false, projectId, block });

  if (store.scenes[projectId] === undefined) return fail({ reason: "not_found" });

  const review = reviews[projectId];
  if (review === undefined) return fail({ reason: "no_review" });

  const version = deployableVersion(review);
  if (version === null) return fail({ reason: "not_approved" });

  // Dereference the APPROVED version's content — deliberately not getLatest, so a
  // post-approval edit (a higher revision) does not auto-deploy.
  const revision = getVersion(store, projectId, version);
  if (revision === undefined) return fail({ reason: "approved_version_missing", version });

  // Final gate before content goes live: re-validate (未驗證內容不得上線).
  const validation = validateSceneScript(revision.scene);
  if (!validation.ok) return fail({ reason: "invalid", version, issues: validation.issues });

  return { ok: true, projectId, version, scene: validation.scene };
}

/**
 * Build the whole deploy surface from a (store, reviews) pair: every project that
 * resolves goes into `catalog` **keyed by its approved scene's runtime sceneId**
 * (the id the room/client load by — see {@link DeployCatalog}); every one that
 * doesn't is recorded in `excluded` with its reason. Iterates the repository's
 * projects in id order, so the catalog and the audit list are both deterministic.
 *
 * Because the key is the scene's `sceneId` (content) rather than the project id,
 * two different approved projects can resolve to the *same* sceneId — a genuine
 * deploy ambiguity. We do NOT silently let one overwrite the other (that would
 * undermine this module's whole point of a structurally-trustworthy deploy
 * surface): the first project in id order keeps the slot, and every later
 * claimant is withheld with a typed `scene_id_conflict` naming the winner.
 */
export function buildDeployCatalog(store: SceneStore, reviews: ReviewMap): DeployCatalog {
  const catalog: Record<string, Scene> = {};
  const excluded: ExcludedProject[] = [];
  const claimedBy = new Map<string, string>(); // sceneId → winning projectId

  for (const projectId of Object.keys(store.scenes).sort()) {
    const resolution = resolveDeployable(store, reviews, projectId);
    if (!resolution.ok) {
      excluded.push({ projectId: resolution.projectId, block: resolution.block });
      continue;
    }
    const sceneId = resolution.scene.sceneId;
    const winner = claimedBy.get(sceneId);
    if (winner !== undefined) {
      excluded.push({
        projectId: resolution.projectId,
        block: { reason: "scene_id_conflict", sceneId, claimedBy: winner },
      });
      continue;
    }
    claimedBy.set(sceneId, resolution.projectId);
    catalog[sceneId] = resolution.scene;
  }

  return { catalog, excluded };
}

/**
 * Thin read-model façade over a (store, reviews) pair, mirroring the stateful
 * style of `SceneRepository` / `ReviewWorkflow`. It derives live from the held
 * references on each call — it is a *view*, not a store. Swap in fresh data with
 * `update`; both the repository and the review records are immutable values that
 * get replaced wholesale upstream, so holding references and re-deriving is the
 * honest design (no stale snapshot baked in at construction).
 */
export class PublishRegistry {
  private store: SceneStore;
  private reviews: ReviewMap;

  constructor(store: SceneStore, reviews: ReviewMap) {
    this.store = store;
    this.reviews = reviews;
  }

  /** Point the view at fresh content and/or review state. */
  update(store: SceneStore, reviews: ReviewMap): void {
    this.store = store;
    this.reviews = reviews;
  }

  /** The deploy verdict for one project (the per-project *authoring* check). */
  resolve(projectId: string): DeployResolution {
    return resolveDeployable(this.store, this.reviews, projectId);
  }

  /**
   * Whether the room may switch the whole room to this **runtime sceneId** — i.e.
   * some approved + valid project resolves to it. This is the `SceneGate` the
   * server consults during a switch, which speaks sceneId (`loadScene` targets,
   * the client `SceneCatalog`, `currentScene`), so it deliberately keys on the
   * scene's `sceneId`, NOT a project id — distinct from {@link resolve}, the
   * per-project authoring lookup. Re-derives the catalog per call; a scene switch
   * is rare (not per-frame), and a Phase 2 backend can cache it if needed.
   */
  canDeploy(sceneId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.catalog().catalog, sceneId);
  }

  /** The full deploy surface (approved+valid catalog + excluded audit). */
  catalog(): DeployCatalog {
    return buildDeployCatalog(this.store, this.reviews);
  }
}
