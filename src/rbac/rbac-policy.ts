import { z } from "zod";

/**
 * RBAC policy — the pure **role × permission matrix** plus its guard (FR-S7:
 * 管理使用者驗證、權限〔設計師／審核者／玩家／管理員〕與 AI 配額；spec §2.3). A
 * "permission" here is one coarse-grained capability the system gates (the
 * "action" half of the classic RBAC role×action matrix; named `Permission` to
 * avoid colliding with the Layer 1 scene-trigger `Action` type).
 *
 * This is the access-control prerequisite the rest of Phase 3/4 leans on: the
 * review queue and the Phase 4 審核分流 (review routing) both need to ask "may
 * THIS role do THIS thing?" before they touch a script (spec dev-plan line:
 * 「角色是審核佇列與 Phase 4 審核分流的前置」). So this brain answers exactly that
 * one question, and nothing else.
 *
 * Same seam philosophy as the rest of the repo (pure brain + thin adapter):
 *   - Authentication (who you are — a JWT/Auth0/Clerk session resolving to a
 *     {@link Role}) is I/O and lives OUTSIDE this module, in a transport-side
 *     adapter (like `ws` / the z.ai client). That adapter validates the untrusted
 *     role claim with {@link RoleSchema} at the boundary, then hands a typed
 *     `Role` here.
 *   - This module is *authorization*: a pure, deterministic, no-clock, no-I/O
 *     function of (role, permission) → allowed? (§5.2 T1). The matrix is the
 *     single source of truth; consumers never hand-roll `if (role === "admin")`.
 *
 * The matrix is more than a lookup table — it encodes **separation of duties**,
 * the safety property review hinges on (FR-R「核可後始可下發」):
 *   - A designer can author + submit + AI-generate, but **cannot approve** their
 *     own (or anyone's) work — `review:approve` is not in their set.
 *   - A reviewer can view + approve + reject, but **cannot author** — they cannot
 *     edit a script around the review gate (`scene:edit` is not in their set).
 *   - **Only admin** can `scene:deploy` (push approved content live), manage users
 *     and manage AI quota. Approval (`review:approve`) and deploy (`scene:deploy`)
 *     are deliberately distinct privileges: signing off on content is not the same
 *     authority as rolling it out to players.
 *   - admin is a **superuser** (the union of every permission) — the conventional,
 *     footgun-free default for 系統管理員, derived from {@link PermissionSchema} so
 *     it can never silently drift out of sync with the permission list.
 */

/**
 * The four user roles (spec §2.3). Inbound role claims (from a verified session
 * token) are UNTRUSTED and must be parsed with this schema at the transport
 * boundary before reaching {@link can} / {@link authorize} — same discipline as
 * every other Zod boundary in the repo.
 */
export const RoleSchema = z.enum(["designer", "reviewer", "player", "admin"]);
export type Role = z.infer<typeof RoleSchema>;

/**
 * The permission-checked capabilities across the platform. Coarse-grained on
 * purpose (one entry per meaningful capability, not per HTTP route), each mapping
 * to a concrete module / FR:
 *   - `scene:create` / `scene:edit` — authoring CRUD (scene-repository; FR-E1/FR-S1).
 *   - `scene:generate`             — invoke the AI proxy (ai-proxy; FR-A*, AI quota).
 *   - `scene:submit`               — submit a draft for review (review-workflow; FR-R).
 *   - `review:view`                — read pending content + diff (review-diff; FR-R1).
 *   - `review:approve` / `review:reject` — the review gate (review-workflow; FR-R2/R3).
 *   - `scene:deploy`               — push approved content live (scene-publishing; FR-S).
 *   - `room:join`                  — enter a Room to experience a scene (FR-X).
 *   - `admin:manage_users` / `admin:manage_quota` — FR-S7 administration.
 */
export const PermissionSchema = z.enum([
  "scene:create",
  "scene:edit",
  "scene:submit",
  "scene:generate",
  "review:view",
  "review:approve",
  "review:reject",
  "scene:deploy",
  "room:join",
  "admin:manage_users",
  "admin:manage_quota",
]);
export type Permission = z.infer<typeof PermissionSchema>;

/** Every permission — the source of truth for admin's superuser set. */
const ALL_PERMISSIONS: readonly Permission[] = PermissionSchema.options;

/**
 * The grants for the three non-admin roles. admin is derived as a superuser
 * below (the union of {@link ALL_PERMISSIONS}) so it never drifts when a new
 * permission is added. The separation-of-duties invariants live here: note the
 * designer set has no `review:*` and the reviewer set has no `scene:edit`/
 * `scene:create`.
 */
const BASE_GRANTS: Record<Exclude<Role, "admin">, readonly Permission[]> = {
  designer: [
    "scene:create",
    "scene:edit",
    "scene:submit",
    "scene:generate",
    "room:join",
  ],
  reviewer: ["review:view", "review:approve", "review:reject", "room:join"],
  player: ["room:join"],
};

/**
 * The resolved policy: role → the set of permissions it holds. admin gets the
 * full permission set (superuser); everyone else gets their {@link BASE_GRANTS}.
 * Built once at module load as `ReadonlySet`s so it is never mutated.
 */
const POLICY: Record<Role, ReadonlySet<Permission>> = {
  designer: new Set(BASE_GRANTS.designer),
  reviewer: new Set(BASE_GRANTS.reviewer),
  player: new Set(BASE_GRANTS.player),
  admin: new Set(ALL_PERMISSIONS),
};

/**
 * Does `role` hold `permission`? The core predicate — pure and total over the
 * typed `Role`/`Permission` unions. Callers pass values already parsed by
 * {@link RoleSchema}/{@link PermissionSchema} at the boundary.
 */
export function can(role: Role, permission: Permission): boolean {
  return POLICY[role].has(permission);
}

/**
 * The complete set of permissions `role` holds, in {@link PermissionSchema}
 * declaration order (stable). Useful for surfacing a role's capabilities in UI or
 * for tests. Returns a fresh array; the internal policy is never aliased out.
 */
export function allowedPermissions(role: Role): readonly Permission[] {
  const granted = POLICY[role];
  return ALL_PERMISSIONS.filter((p) => granted.has(p));
}

/** A denied authorization carries the role/permission so callers can log/surface it. */
export type AuthorizationResult =
  | { ok: true }
  | { ok: false; reason: "forbidden"; role: Role; permission: Permission };

/**
 * Guard form of {@link can}, returning a typed Result instead of a bare boolean —
 * the repo convention for failable operations (never an exception for an expected
 * "not allowed" path). A denial names the offending `role`/`permission` so the
 * transport can log a structured `message.rejected{reason:"forbidden"}` and the
 * UI can explain why.
 */
export function authorize(role: Role, permission: Permission): AuthorizationResult {
  return can(role, permission)
    ? { ok: true }
    : { ok: false, reason: "forbidden", role, permission };
}
