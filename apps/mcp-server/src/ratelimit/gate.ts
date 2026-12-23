import type { NextFunction, Request, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Pool } from "pg";

import { emitToolAudit, type AuditSink } from "../audit/audit.js";
import { appendAuditEvent } from "../audit/ledger.js";
import { tenantFromPrincipal, userIdFromPrincipal } from "../auth/principal.js";
import { withTenantTransaction } from "../db/pool.js";
import { newCorrelationId } from "../observability/correlation.js";
import {
  RateLimitBackendError,
  rateLimitKey,
  tierFromScopes,
  type RateLimitDecision,
  type RateLimitTier,
  type RateLimiter,
} from "./limiter.js";

/**
 * Value carried in the audit event's `tool` field for gate decisions: the
 * audited unit is the rate-limit gate itself, since a denied request never
 * reaches a tool.
 */
export const RATE_LIMIT_AUDIT_TOOL = "rate_limit";

export type RateLimitGateOptions = {
  /** Active limiter, or undefined when rate limiting is disabled. */
  limiter: RateLimiter | undefined;
  /** Audit sink for denial events; undefined only in tests. */
  auditSink: AuditSink | undefined;
  /**
   * Pool for the durable audit ledger (Step 7). Denials are recorded on the
   * chain in their own tenant transaction; a ledger failure propagates, so a
   * denial is never served unaudited. Undefined when no database is
   * configured, in which case the stderr sink is the only audit trail.
   */
  pool: Pool | undefined;
};

function rateLimitErrorBody(message: string): {
  jsonrpc: "2.0";
  id: null;
  error: { code: number; message: string };
} {
  return {
    jsonrpc: "2.0",
    // The gate never parses the request body, so it cannot echo a request id.
    id: null,
    error: { code: -32000, message },
  };
}

/**
 * Express middleware that consumes one token from the caller's bucket for
 * every authenticated POST to the MCP endpoint.
 *
 * Placement contract: it runs after `requireBearerAuth`, which attaches the
 * verified principal to `request.auth`. The bucket key is built only from
 * verified principal claims (tenant, subject, scope-derived tier); client
 * headers and tool arguments never take part.
 *
 * - No limiter configured (`VALKEY_URL` unset): disabled (development mode).
 * - Non-POST requests (the 405-answered GET/DELETE): no budget consumed.
 * - Budget exhausted: `429` with `Retry-After` (whole seconds) and a
 *   JSON-RPC error envelope (`id: null`, code `-32000`), plus a `rate_limited`
 *   audit event and — when a database is configured — a durable ledger row.
 * - Backend unavailable: fail closed — `503` with `Retry-After: 5` and an
 *   `error` audit event. An unreachable limiter is never a free pass.
 */
export function createRateLimitGate(
  options: RateLimitGateOptions,
): (request: Request, response: Response, next: NextFunction) => Promise<void> {
  return async (request, response, next) => {
    const { limiter, auditSink, pool } = options;
    if (limiter === undefined || request.method !== "POST") {
      next();
      return;
    }

    // requireBearerAuth guarantees a verified principal. If one is somehow
    // absent the gate cannot key the bucket, so it fails closed with an
    // internal error rather than forwarding an unthrottled request.
    const principal = (request as Request & { auth?: AuthInfo }).auth;
    let tenantId: string;
    let userId: string;
    let tier: RateLimitTier;
    try {
      tenantId = tenantFromPrincipal(principal);
      userId = userIdFromPrincipal(principal);
      tier = tierFromScopes(principal?.scopes ?? []);
    } catch (error) {
      next(error);
      return;
    }

    const correlationId = newCorrelationId();
    const actor = principal?.clientId ?? "unknown";

    let decision: RateLimitDecision;
    try {
      decision = await limiter.consume(
        rateLimitKey({ tenantId, userId, tier }),
      );
    } catch (error) {
      if (error instanceof RateLimitBackendError) {
        await emitToolAudit(auditSink, {
          correlationId,
          tenantId,
          actor,
          tool: RATE_LIMIT_AUDIT_TOOL,
          outcome: "error",
        });
        response.set("Retry-After", "5");
        response
          .status(503)
          .json(rateLimitErrorBody("Rate limiter unavailable"));
        return;
      }
      throw error;
    }

    if (!decision.allowed) {
      await emitToolAudit(auditSink, {
        correlationId,
        tenantId,
        actor,
        tool: RATE_LIMIT_AUDIT_TOOL,
        outcome: "rate_limited",
      });
      // Durable record of the denial (Step 7). Fail closed: if the chain
      // write fails the error propagates and the client gets a 500 rather
      // than an unaudited 429.
      if (pool !== undefined) {
        await withTenantTransaction(pool, tenantId, (client) =>
          appendAuditEvent(client, {
            tenantId,
            actorUserId: userId,
            clientId: actor,
            toolName: RATE_LIMIT_AUDIT_TOOL,
            sanitizedArgs: {},
            policyDecision: "rate_limited",
            redactedCount: 0,
          }),
        );
      }
      response.set("Retry-After", String(decision.retryAfterSeconds ?? 1));
      response.status(429).json(rateLimitErrorBody("Rate limit exceeded"));
      return;
    }

    next();
  };
}
