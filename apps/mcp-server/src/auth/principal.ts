import type { AuthInfo } from "@modelcontextprotocol/server";

import type { VerifiedPrincipal } from "./verifier.js";

/**
 * Reads the tenant identity from a verified principal.
 *
 * The tenant claim is extracted inside the verifier; this is the single
 * place tools read it from. It throws when the principal is absent or the
 * tenant is missing so a request can never proceed without a verified tenant.
 */
export function tenantFromPrincipal(info: AuthInfo | undefined): string {
  if (!info || typeof info !== "object") {
    throw new Error("No verified principal for this request");
  }
  const tenant = (info as Partial<VerifiedPrincipal>).tenantId;
  if (typeof tenant !== "string" || tenant.length === 0) {
    throw new Error("Verified principal is missing a tenant");
  }
  return tenant;
}

/**
 * Whether a verified principal carries the given scope.
 *
 * Authorization is enforced at both discovery/filtering time and invocation
 * time; both checkpoints call this with the same scope.
 */
export function hasScope(info: AuthInfo | undefined, scope: string): boolean {
  return Array.isArray(info?.scopes) && info.scopes.includes(scope);
}

/**
 * Reads the end-user subject from a verified principal.
 *
 * `sub` is extracted inside the verifier and carried on `VerifiedPrincipal`
 * so the rate limiter can key per user from verified claims only. It throws
 * when the principal is absent or the subject is missing so a request can
 * never be keyed without a verified identity.
 */
export function userIdFromPrincipal(info: AuthInfo | undefined): string {
  if (!info || typeof info !== "object") {
    throw new Error("No verified principal for this request");
  }
  const userId = (info as Partial<VerifiedPrincipal>).userId;
  if (typeof userId !== "string" || userId.length === 0) {
    throw new Error("Verified principal is missing a user subject");
  }
  return userId;
}
