import {
  createRequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";

import type { VerifiedPrincipal } from "../auth/verifier.js";

/**
 * Payload sealed into the MRTR `requestState`.
 *
 * It carries no credentials: only the identifiers needed to resume the
 * approval round. The codec adds its own expiry.
 */
export type ApprovalRequestState = {
  proposalId: string;
  toolName: string;
  /** Hash of { tenantId, toolName, args } at proposal time. */
  canonicalArgsHash: string;
};

export type ApprovalStateCodecOptions = {
  /** HMAC-SHA256 key, at least 32 bytes. */
  secret: string;
  /** How long a minted state stays valid, in seconds. */
  ttlSeconds: number;
};

/**
 * HMAC-protected `requestState` for the approval round trip.
 *
 * The value travels through the client (and therefore through the model's
 * context) as opaque base64url, is integrity-protected, and is bound to the
 * authenticated principal: a state minted for one tenant/user is rejected
 * when echoed by another. It is signed, not encrypted, so it must never
 * carry secrets.
 */
export function createApprovalStateCodec(options: ApprovalStateCodecOptions) {
  return createRequestStateCodec<ApprovalRequestState>({
    key: options.secret,
    ttlSeconds: options.ttlSeconds,
    bind: (ctx: ServerContext) => {
      const principal = ctx.http?.authInfo as VerifiedPrincipal | undefined;
      // JSON array encoding is strictly injective: a separator inside a claim
      // can never alias a different tenant/user pair.
      return JSON.stringify([
        principal?.tenantId ?? "",
        principal?.userId ?? "",
      ]);
    },
  });
}

export type ApprovalStateCodec = ReturnType<typeof createApprovalStateCodec>;
