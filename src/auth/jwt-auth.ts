import { SignJWT, jwtVerify, errors } from "jose";
import type { CryptoKey, KeyObject } from "jose";
import { RoleSchema } from "../rbac/rbac-policy.js";
import type { Role } from "../rbac/rbac-policy.js";

/**
 * Self-hosted JWT authentication adapter — the thin, I/O-bearing「你是誰」half of
 * Phase 3 身分驗證 (FR-S7). It sits exactly at the seam the pure `rbac-policy`
 * brain describes: **authentication** (decode + verify a token, prove identity)
 * is transport-side I/O and lives OUTSIDE the barrel (`src/index.ts` never
 * re-exports it), whereas **authorization** (`can` / `authorize`) is the pure,
 * barrel-exported policy. This module's one job is to take an untrusted token
 * string, cryptographically verify it, validate the `role` claim with the pure
 * `RoleSchema`, and hand a typed {@link Role} to the rest of the system. Nothing
 * downstream ever hand-parses a token or trusts a raw role string.
 *
 * Built on `jose` (zero-dependency, runs on Node + browser): the auth server
 * signs tokens with {@link createJwtIssuer}; every transport boundary verifies
 * them with {@link createJwtVerifier}. Both accept an injected key so the whole
 * sign → verify round-trip is headless, deterministic, and unit-testable with no
 * network — a symmetric HS256 secret (`Uint8Array`) for a single-service deploy,
 * or an asymmetric keypair (e.g. EdDSA) when the signer and verifiers are
 * separate processes (sign with the private key, verify with the public one).
 *
 * Same discipline as the rest of the repo: failable verification returns a typed
 * Result ({@link VerifyResult}), never throws as control flow — jose throws on a
 * bad signature / expiry / claim mismatch, and we map each to a named reason a
 * transport can log (`message.rejected{reason}`) or surface in the UI.
 *
 * Self-hosted JWT (vs. a third-party IdP) buys one thing the XR flow specifically
 * wants: the auth server can mint a frictionless **guest/player token** for a
 * Quest user (role `"player"`, scoped to a roomId, short TTL) without a password
 * entry or an external round-trip — see {@link JwtIssuer.mintGuestToken}. Phase
 * 0–2 used a fixed dev/guest identity; this is the upgrade path to real,
 * role-bearing tokens that the RBAC matrix then gates.
 *
 * The real identity provider integration (a login route that authenticates a user
 * and calls `mintAccessToken`, a JWKS endpoint, refresh tokens, revocation) is the
 * deployment's concern; this adapter is the verify/sign primitive those build on.
 */

/** A key usable for signing or verifying — a symmetric secret or an asymmetric key. */
export type JwtKey = Uint8Array | CryptoKey | KeyObject;

/** The identity proven by a verified token. */
export interface AuthenticatedUser {
  /** The token subject (`sub`) — the stable user/principal id. */
  readonly userId: string;
  /** The role claim, validated against {@link RoleSchema} (never a raw string). */
  readonly role: Role;
  /** Room scope from a guest token's `room` claim, when present. */
  readonly roomId?: string;
  /** `iat` (issued-at, epoch seconds), when present. */
  readonly issuedAt?: number;
  /** `exp` (expiry, epoch seconds), when present. */
  readonly expiresAt?: number;
}

/** Why a token failed verification — each a named, loggable reason. */
export type AuthFailureReason =
  /** Bad signature, malformed token, wrong algorithm, or issuer/audience mismatch. */
  | "invalid_token"
  /** The token's `exp` has passed. */
  | "expired"
  /** A required claim is absent (no `sub`, or no `role`). */
  | "missing_claim"
  /** The `role` claim is present but not one of the known roles. */
  | "invalid_role";

/** Typed outcome of {@link JwtVerifier.verify} — never thrown. */
export type VerifyResult =
  | { ok: true; user: AuthenticatedUser }
  | { ok: false; reason: AuthFailureReason; message: string };

export interface JwtVerifierOptions {
  /** Verification key: the HS* secret, or the asymmetric *public* key. */
  readonly key: JwtKey;
  /**
   * Accepted signature algorithms — a whitelist passed straight to jose. Setting
   * this is a security best practice (prevents algorithm-confusion): e.g.
   * `["HS256"]` for a symmetric secret, `["EdDSA"]` for an Ed25519 keypair.
   */
  readonly algorithms?: readonly string[];
  /** Required `iss` claim; tokens with a different issuer are rejected. */
  readonly issuer?: string;
  /** Required `aud` claim; tokens with a different audience are rejected. */
  readonly audience?: string;
  /** Leeway (seconds) for `exp`/`nbf` to tolerate small clock skew. */
  readonly clockToleranceSeconds?: number;
}

export interface JwtVerifier {
  /** Verify a token string, returning a typed identity or a typed failure. */
  verify(token: string): Promise<VerifyResult>;
}

/**
 * Create a token verifier. The returned {@link JwtVerifier.verify} cryptographically
 * verifies the signature + standard claims (exp/iss/aud) via jose, then validates
 * the custom `role` claim with {@link RoleSchema} and extracts `sub` → userId and
 * an optional `room` → roomId. Any failure is mapped to a typed {@link VerifyResult}.
 */
export function createJwtVerifier(options: JwtVerifierOptions): JwtVerifier {
  const { key } = options;
  // Build the jose options object conditionally (exactOptionalPropertyTypes:
  // never set a key to `undefined`).
  const verifyOptions: {
    algorithms?: string[];
    issuer?: string;
    audience?: string;
    clockTolerance?: number;
  } = {};
  if (options.algorithms !== undefined) verifyOptions.algorithms = [...options.algorithms];
  if (options.issuer !== undefined) verifyOptions.issuer = options.issuer;
  if (options.audience !== undefined) verifyOptions.audience = options.audience;
  if (options.clockToleranceSeconds !== undefined) {
    verifyOptions.clockTolerance = options.clockToleranceSeconds;
  }

  return {
    async verify(token: string): Promise<VerifyResult> {
      let payload;
      try {
        const result = await jwtVerify(token, key, verifyOptions);
        payload = result.payload;
      } catch (err) {
        // jose throws typed errors; expiry is the one we surface distinctly.
        if (err instanceof errors.JWTExpired) {
          return { ok: false, reason: "expired", message: err.message };
        }
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: "invalid_token", message };
      }

      const userId = payload.sub;
      if (typeof userId !== "string" || userId === "") {
        return { ok: false, reason: "missing_claim", message: "token has no subject (sub) claim" };
      }

      const roleClaim = (payload as Record<string, unknown>)["role"];
      if (roleClaim === undefined) {
        return { ok: false, reason: "missing_claim", message: "token has no role claim" };
      }
      const parsedRole = RoleSchema.safeParse(roleClaim);
      if (!parsedRole.success) {
        return {
          ok: false,
          reason: "invalid_role",
          message: `token role claim is not a known role: ${JSON.stringify(roleClaim)}`,
        };
      }

      const roomClaim = (payload as Record<string, unknown>)["room"];
      const user: AuthenticatedUser = {
        userId,
        role: parsedRole.data,
        ...(typeof roomClaim === "string" ? { roomId: roomClaim } : {}),
        ...(typeof payload.iat === "number" ? { issuedAt: payload.iat } : {}),
        ...(typeof payload.exp === "number" ? { expiresAt: payload.exp } : {}),
      };
      return { ok: true, user };
    },
  };
}

export interface JwtIssuerOptions {
  /** Signing key: the HS* secret, or the asymmetric *private* key. */
  readonly key: JwtKey;
  /** Signature algorithm to stamp in the JWS header, e.g. `"HS256"` or `"EdDSA"`. */
  readonly algorithm: string;
  /** `iss` claim to stamp on every token (verifiers can require it). */
  readonly issuer?: string;
  /** `aud` claim to stamp on every token. */
  readonly audience?: string;
}

/** Input for a full access token (an authenticated, role-bearing principal). */
export interface AccessTokenInput {
  /** The principal id → `sub`. */
  readonly userId: string;
  /** The role to embed → `role` claim (the RBAC matrix gates on it). */
  readonly role: Role;
  /** Lifetime in seconds from now → `exp`. */
  readonly ttlSeconds: number;
}

/** Input for a frictionless guest/player token scoped to a room. */
export interface GuestTokenInput {
  /** The guest principal id → `sub`. */
  readonly userId: string;
  /** The room this guest is scoped to → `room` claim. */
  readonly roomId: string;
  /** Lifetime in seconds from now → `exp` (keep short for guests). */
  readonly ttlSeconds: number;
}

export interface JwtIssuer {
  /** Mint a signed access token carrying the given role. */
  mintAccessToken(input: AccessTokenInput): Promise<string>;
  /**
   * Mint a signed guest token (role `"player"`, scoped to a room). The XR-flow
   * convenience: a Quest user joins a room without a password or IdP round-trip.
   */
  mintGuestToken(input: GuestTokenInput): Promise<string>;
}

/**
 * Create a token issuer (the auth server's signing half). Both mint methods stamp
 * `iat` + a relative `exp`, plus the configured `iss`/`aud`, and sign with the
 * injected key. Headless: pass the same secret (HS256) or the private key (EdDSA)
 * the tests/verifier use.
 */
export function createJwtIssuer(options: JwtIssuerOptions): JwtIssuer {
  const { key, algorithm } = options;

  function sign(claims: Record<string, unknown>, subject: string, ttlSeconds: number): Promise<string> {
    const builder = new SignJWT(claims)
      .setProtectedHeader({ alg: algorithm })
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`);
    if (options.issuer !== undefined) builder.setIssuer(options.issuer);
    if (options.audience !== undefined) builder.setAudience(options.audience);
    return builder.sign(key as Parameters<SignJWT["sign"]>[0]);
  }

  return {
    mintAccessToken(input: AccessTokenInput): Promise<string> {
      return sign({ role: input.role }, input.userId, input.ttlSeconds);
    },
    mintGuestToken(input: GuestTokenInput): Promise<string> {
      // Guests are always role "player", scoped to a room.
      return sign({ role: "player", room: input.roomId }, input.userId, input.ttlSeconds);
    },
  };
}

/**
 * Convenience: turn a UTF-8 secret string into the `Uint8Array` HS* key jose
 * wants. (The secret itself must come from config/env, never hard-coded.)
 */
export function hmacKeyFromSecret(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}
