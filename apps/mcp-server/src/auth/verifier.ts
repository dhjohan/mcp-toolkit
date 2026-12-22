import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import {
  OAuthError,
  OAuthErrorCode,
  type AuthInfo,
} from "@modelcontextprotocol/server";

import type { AuthConfig } from "../config.js";

/**
 * A verified access token plus the identity claims extracted from its payload.
 *
 * `AuthInfo` intentionally carries only the identity fields the SDK surfaces
 * to handlers. The tenant identity and end-user subject live in dedicated
 * claims and are carried here so tools and the rate limiter can read them from
 * verified claims only, never from arguments or client headers.
 */
export type VerifiedPrincipal = AuthInfo & {
  tenantId: string;
  /** End-user subject (`sub`), used for per-user rate-limit keying. */
  userId: string;
};

/**
 * Verifier that preserves the identity-bearing principal. Assignable to the
 * SDK's `OAuthTokenVerifier` (VerifiedPrincipal extends AuthInfo), while
 * callers typed against this interface — e.g. the tests and future tools —
 * keep access to `tenantId` and `userId` without casts.
 */
export type VerifiedTokenVerifier = {
  verifyAccessToken(token: string): Promise<VerifiedPrincipal>;
};

const CLOCK_TOLERANCE_SECONDS = 60;

const ALLOWED_ALGORITHMS = ["RS256", "ES256"] as const;

function firstNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function scopesFromClaims(payload: JWTPayload): string[] {
  const scopes = new Set<string>();
  if (typeof payload.scope === "string") {
    for (const scope of payload.scope.split(" ")) {
      if (scope.length > 0) scopes.add(scope);
    }
  }
  if (Array.isArray(payload.scp)) {
    for (const scope of payload.scp) {
      if (typeof scope === "string" && scope.length > 0) scopes.add(scope);
    }
  }
  return [...scopes];
}

function invalidToken(): OAuthError {
  // The message is deliberately generic: it never echoes token material,
  // claim values, or internal key paths to the client.
  return new OAuthError(
    OAuthErrorCode.InvalidToken,
    "Access token is invalid, expired, or not intended for this resource",
  );
}

/**
 * Builds a {@link VerifiedTokenVerifier} that validates Keycloak-issued access
 * tokens against the configured issuer, audience, and JWKS endpoint.
 *
 * Verification fails closed: any signature, issuer, audience, expiry, or
 * missing-tenant-claim problem raises an {@link OAuthError} that the bearer
 * middleware maps to a 401/403 challenge. No raw token or claim value is
 * ever embedded in an error.
 */
export function createTokenVerifier(config: AuthConfig): VerifiedTokenVerifier {
  const jwks = createRemoteJWKSet(new URL(config.jwksUri));

  return {
    async verifyAccessToken(token: string): Promise<VerifiedPrincipal> {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, jwks, {
          issuer: config.issuer,
          audience: config.resourceUrl,
          algorithms: [...ALLOWED_ALGORITHMS],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
          requiredClaims: ["exp"],
        }));
      } catch {
        throw invalidToken();
      }

      const tenantId = firstNonEmptyString(payload[config.tenantClaim]);
      if (!tenantId) {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          "Access token is missing the required tenant claim",
        );
      }

      const userId = firstNonEmptyString(payload.sub);
      if (!userId) {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          "Access token is missing a subject identifier",
        );
      }

      const expiresAt = payload.exp;
      if (typeof expiresAt !== "number") {
        throw invalidToken();
      }

      const clientId =
        firstNonEmptyString(payload.azp) ??
        firstNonEmptyString(payload.client_id) ??
        firstNonEmptyString(payload.sub);
      if (!clientId) {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          "Access token is missing a client or subject identifier",
        );
      }

      return {
        token,
        clientId,
        scopes: scopesFromClaims(payload),
        expiresAt,
        resource: new URL(config.resourceUrl),
        tenantId,
        userId,
      };
    },
  };
}
