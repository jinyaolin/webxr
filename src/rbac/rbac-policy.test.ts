import { describe, it, expect } from "vitest";
import {
  can,
  allowedPermissions,
  authorize,
  RoleSchema,
  PermissionSchema,
  type Role,
  type Permission,
} from "./rbac-policy.js";

const ROLES: readonly Role[] = ["designer", "reviewer", "player", "admin"];
const ALL_PERMISSIONS: readonly Permission[] = PermissionSchema.options;

describe("RBAC policy — can()", () => {
  it("grants the designer authoring + AI generation + submit, but NOT review/deploy/admin", () => {
    expect(can("designer", "scene:create")).toBe(true);
    expect(can("designer", "scene:edit")).toBe(true);
    expect(can("designer", "scene:submit")).toBe(true);
    expect(can("designer", "scene:generate")).toBe(true);
    expect(can("designer", "room:join")).toBe(true);
    // Separation of duties: a designer cannot approve work or deploy.
    expect(can("designer", "review:approve")).toBe(false);
    expect(can("designer", "review:reject")).toBe(false);
    expect(can("designer", "review:view")).toBe(false);
    expect(can("designer", "scene:deploy")).toBe(false);
    expect(can("designer", "admin:manage_users")).toBe(false);
    expect(can("designer", "admin:manage_quota")).toBe(false);
  });

  it("grants the reviewer the review gate, but NOT authoring/deploy/admin", () => {
    expect(can("reviewer", "review:view")).toBe(true);
    expect(can("reviewer", "review:approve")).toBe(true);
    expect(can("reviewer", "review:reject")).toBe(true);
    expect(can("reviewer", "room:join")).toBe(true);
    // Separation of duties: a reviewer cannot author around the review gate.
    expect(can("reviewer", "scene:create")).toBe(false);
    expect(can("reviewer", "scene:edit")).toBe(false);
    expect(can("reviewer", "scene:submit")).toBe(false);
    expect(can("reviewer", "scene:generate")).toBe(false);
    expect(can("reviewer", "scene:deploy")).toBe(false);
    expect(can("reviewer", "admin:manage_users")).toBe(false);
  });

  it("grants the player only room:join", () => {
    expect(can("player", "room:join")).toBe(true);
    for (const permission of ALL_PERMISSIONS) {
      if (permission === "room:join") continue;
      expect(can("player", permission)).toBe(false);
    }
  });

  it("makes admin a superuser — every permission is allowed", () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(can("admin", permission)).toBe(true);
    }
  });

  it("only admin may deploy, manage users, or manage AI quota", () => {
    const adminOnly: readonly Permission[] = [
      "scene:deploy",
      "admin:manage_users",
      "admin:manage_quota",
    ];
    for (const permission of adminOnly) {
      expect(can("admin", permission)).toBe(true);
      expect(can("designer", permission)).toBe(false);
      expect(can("reviewer", permission)).toBe(false);
      expect(can("player", permission)).toBe(false);
    }
  });
});

describe("RBAC policy — separation of duties (the safety invariant)", () => {
  it("no single non-admin role can both author and approve", () => {
    for (const role of ["designer", "reviewer", "player"] as const) {
      const authors = can(role, "scene:edit") || can(role, "scene:create");
      const approves = can(role, "review:approve");
      expect(authors && approves).toBe(false);
    }
  });
});

describe("RBAC policy — allowedPermissions()", () => {
  it("returns the full, declaration-ordered set for each role", () => {
    expect(allowedPermissions("designer")).toEqual([
      "scene:create",
      "scene:edit",
      "scene:submit",
      "scene:generate",
      "room:join",
    ]);
    expect(allowedPermissions("reviewer")).toEqual([
      "review:view",
      "review:approve",
      "review:reject",
      "room:join",
    ]);
    expect(allowedPermissions("player")).toEqual(["room:join"]);
    expect(allowedPermissions("admin")).toEqual(ALL_PERMISSIONS);
  });

  it("is consistent with can() for every role × permission", () => {
    for (const role of ROLES) {
      const allowed = new Set(allowedPermissions(role));
      for (const permission of ALL_PERMISSIONS) {
        expect(allowed.has(permission)).toBe(can(role, permission));
      }
    }
  });

  it("returns a fresh array that does not alias internal state", () => {
    const first = allowedPermissions("player") as Permission[];
    first.push("scene:deploy");
    // Mutating the returned array must not leak into the policy.
    expect(allowedPermissions("player")).toEqual(["room:join"]);
    expect(can("player", "scene:deploy")).toBe(false);
  });
});

describe("RBAC policy — authorize() typed Result", () => {
  it("returns ok:true when permitted", () => {
    expect(authorize("reviewer", "review:approve")).toEqual({ ok: true });
  });

  it("returns a typed forbidden Result (naming role + permission) when denied", () => {
    expect(authorize("designer", "review:approve")).toEqual({
      ok: false,
      reason: "forbidden",
      role: "designer",
      permission: "review:approve",
    });
  });

  it("agrees with can() for every role × permission", () => {
    for (const role of ROLES) {
      for (const permission of ALL_PERMISSIONS) {
        expect(authorize(role, permission).ok).toBe(can(role, permission));
      }
    }
  });
});

describe("RBAC policy — Zod boundary schemas (untrusted claims)", () => {
  it("accepts the four valid roles and rejects anything else", () => {
    for (const role of ROLES) {
      expect(RoleSchema.safeParse(role).success).toBe(true);
    }
    expect(RoleSchema.safeParse("superadmin").success).toBe(false);
    expect(RoleSchema.safeParse("").success).toBe(false);
    expect(RoleSchema.safeParse(42).success).toBe(false);
    expect(RoleSchema.safeParse(null).success).toBe(false);
  });

  it("accepts known permissions and rejects unknown ones", () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(PermissionSchema.safeParse(permission).success).toBe(true);
    }
    expect(PermissionSchema.safeParse("scene:delete").success).toBe(false);
    expect(PermissionSchema.safeParse("evalJs").success).toBe(false);
    expect(PermissionSchema.safeParse(undefined).success).toBe(false);
  });
});
