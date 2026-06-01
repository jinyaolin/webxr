import { describe, it, expect } from "vitest";
import { SignJWT, generateKeyPair } from "jose";
import {
  createJwtIssuer,
  createJwtVerifier,
  hmacKeyFromSecret,
} from "./jwt-auth.js";
import { authorize, can } from "../rbac/rbac-policy.js";

/**
 * Headless tests for the self-hosted JWT auth adapter. The whole sign → verify
 * round-trip runs on injected keys (a symmetric HS256 secret and an asymmetric
 * EdDSA keypair), so there's no network, no clock dependency beyond the tokens we
 * mint, and no external IdP — exactly the seam discipline the rest of the repo
 * uses. We also prove the *verified* role drives the pure `rbac-policy` brain,
 * closing the authentication → authorization loop.
 */

const SECRET = hmacKeyFromSecret("test-secret-please-rotate-in-prod-xxxxx");

/** Current epoch seconds — for crafting tokens with explicit iat/exp. */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe("jwt-auth — HS256 round-trip", () => {
  it("mints and verifies an access token carrying a typed role", async () => {
    const issuer = createJwtIssuer({ key: SECRET, algorithm: "HS256" });
    const verifier = createJwtVerifier({ key: SECRET, algorithms: ["HS256"] });

    const token = await issuer.mintAccessToken({
      userId: "user-1",
      role: "designer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.user.userId).toBe("user-1");
      expect(result.user.role).toBe("designer");
      expect(result.user.roomId).toBeUndefined();
      expect(typeof result.user.issuedAt).toBe("number");
      expect(typeof result.user.expiresAt).toBe("number");
    }
  });

  it("mints a guest token: role player, scoped to a roomId", async () => {
    const issuer = createJwtIssuer({ key: SECRET, algorithm: "HS256" });
    const verifier = createJwtVerifier({ key: SECRET, algorithms: ["HS256"] });

    const token = await issuer.mintGuestToken({
      userId: "guest-42",
      roomId: "room-a",
      ttlSeconds: 600,
    });
    const result = await verifier.verify(token);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.user.userId).toBe("guest-42");
      expect(result.user.role).toBe("player");
      expect(result.user.roomId).toBe("room-a");
    }
  });
});

describe("jwt-auth — EdDSA (asymmetric) round-trip", () => {
  it("signs with the private key and verifies with the public key", async () => {
    const { privateKey, publicKey } = await generateKeyPair("EdDSA");
    const issuer = createJwtIssuer({ key: privateKey, algorithm: "EdDSA" });
    const verifier = createJwtVerifier({ key: publicKey, algorithms: ["EdDSA"] });

    const token = await issuer.mintAccessToken({
      userId: "admin-1",
      role: "admin",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.user.role).toBe("admin");
  });

  it("rejects a token signed by a different (unrelated) private key", async () => {
    const a = await generateKeyPair("EdDSA");
    const b = await generateKeyPair("EdDSA");
    const issuer = createJwtIssuer({ key: a.privateKey, algorithm: "EdDSA" });
    // Verify against the WRONG public key (from a different keypair).
    const verifier = createJwtVerifier({ key: b.publicKey, algorithms: ["EdDSA"] });

    const token = await issuer.mintAccessToken({
      userId: "user-1",
      role: "designer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_token");
  });
});

describe("jwt-auth — failure mapping (typed Results, never thrown)", () => {
  const verifier = createJwtVerifier({ key: SECRET, algorithms: ["HS256"] });

  it("maps a tampered signature to invalid_token", async () => {
    const issuer = createJwtIssuer({ key: SECRET, algorithm: "HS256" });
    const token = await issuer.mintAccessToken({
      userId: "user-1",
      role: "designer",
      ttlSeconds: 3600,
    });
    // Corrupt the signature segment (last of the three dot-delimited parts).
    const parts = token.split(".");
    parts[2] = parts[2]!.slice(0, -2) + (parts[2]!.endsWith("a") ? "bb" : "aa");
    const tampered = parts.join(".");

    const result = await verifier.verify(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_token");
  });

  it("maps a garbage / non-JWT string to invalid_token", async () => {
    const result = await verifier.verify("not-a-jwt");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_token");
  });

  it("maps an expired token to expired", async () => {
    const past = nowSeconds() - 100;
    const expiredToken = await new SignJWT({ role: "designer" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt(past - 50)
      .setExpirationTime(past)
      .sign(SECRET);

    const result = await verifier.verify(expiredToken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("maps a missing subject (sub) to missing_claim", async () => {
    const noSub = await new SignJWT({ role: "designer" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(SECRET);

    const result = await verifier.verify(noSub);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("missing_claim");
  });

  it("maps a missing role claim to missing_claim", async () => {
    const noRole = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(SECRET);

    const result = await verifier.verify(noRole);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("missing_claim");
  });

  it("maps an unknown role claim to invalid_role (RoleSchema gate)", async () => {
    const badRole = await new SignJWT({ role: "wizard" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(SECRET);

    const result = await verifier.verify(badRole);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_role");
  });

  it("maps a non-string role claim to invalid_role too", async () => {
    const numericRole = await new SignJWT({ role: 7 })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(SECRET);

    const result = await verifier.verify(numericRole);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_role");
  });
});

describe("jwt-auth — issuer / audience enforcement", () => {
  it("rejects a token whose issuer does not match the required one", async () => {
    const issuer = createJwtIssuer({
      key: SECRET,
      algorithm: "HS256",
      issuer: "auth.example",
    });
    const verifier = createJwtVerifier({
      key: SECRET,
      algorithms: ["HS256"],
      issuer: "other.example",
    });

    const token = await issuer.mintAccessToken({
      userId: "user-1",
      role: "designer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_token");
  });

  it("rejects a token whose audience does not match the required one", async () => {
    const issuer = createJwtIssuer({
      key: SECRET,
      algorithm: "HS256",
      audience: "xr-room",
    });
    const verifier = createJwtVerifier({
      key: SECRET,
      algorithms: ["HS256"],
      audience: "editor-api",
    });

    const token = await issuer.mintAccessToken({
      userId: "user-1",
      role: "designer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_token");
  });

  it("accepts a token whose issuer + audience match", async () => {
    const issuer = createJwtIssuer({
      key: SECRET,
      algorithm: "HS256",
      issuer: "auth.example",
      audience: "xr-room",
    });
    const verifier = createJwtVerifier({
      key: SECRET,
      algorithms: ["HS256"],
      issuer: "auth.example",
      audience: "xr-room",
    });

    const token = await issuer.mintAccessToken({
      userId: "user-1",
      role: "reviewer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.user.role).toBe("reviewer");
  });
});

describe("jwt-auth — verified role drives the rbac-policy brain", () => {
  const issuer = createJwtIssuer({ key: SECRET, algorithm: "HS256" });
  const verifier = createJwtVerifier({ key: SECRET, algorithms: ["HS256"] });

  it("a verified designer token can author but cannot approve (separation of duties)", async () => {
    const token = await issuer.mintAccessToken({
      userId: "designer-1",
      role: "designer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The role flows straight from the verified token into the pure policy.
    expect(authorize(result.user.role, "scene:create").ok).toBe(true);
    expect(authorize(result.user.role, "review:approve").ok).toBe(false);
    expect(can(result.user.role, "scene:deploy")).toBe(false);
  });

  it("a verified reviewer token can approve but cannot edit", async () => {
    const token = await issuer.mintAccessToken({
      userId: "reviewer-1",
      role: "reviewer",
      ttlSeconds: 3600,
    });
    const result = await verifier.verify(token);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(can(result.user.role, "review:approve")).toBe(true);
    expect(can(result.user.role, "scene:edit")).toBe(false);
  });

  it("a verified guest (player) token can join a room", async () => {
    const token = await issuer.mintGuestToken({
      userId: "guest-1",
      roomId: "room-b",
      ttlSeconds: 600,
    });
    const result = await verifier.verify(token);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.user.roomId).toBe("room-b");
    expect(can(result.user.role, "room:join")).toBe(true);
    expect(can(result.user.role, "scene:create")).toBe(false);
  });
});
