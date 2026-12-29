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

export type RateLimitResponseFormat = "jsonrpc" | "rest";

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
  /** HTTP methods that consume budget. Defaults to `["POST"]` (`/mcp`). */
  methods?: readonly string[];
  /**
   * Cooldown window per bucket key for durable 429 ledger writes. The first
   * denial in a window writes immediately; repeats inside the window emit the
   * stderr audit event only, so a 429 burst cannot serialize on the global
   * ledger advisory lock. Defaults to 10_000 ms.
   */
  ledgerCooldownMs?: number;
  /** Maximum cooldown entries kept in memory. Defaults to 10_000. */
  maxTrackedKeys?: number;
  /**
   * Error body shape: JSON-RPC for `/mcp`, REST for `/approve` and
   * `/api/audit`. Defaults to `"jsonrpc"`.
   */
  responseFormat?: RateLimitResponseFormat;
};

function rateLimitErrorBody(
  format: RateLimitResponseFormat,
  message: "Rate limit exceeded" | "Rate limiter unavailable",
): Record<string, unknown> {
  if (format === "rest") {
    return {
      error:
        message === "Rate limit exceeded"
          ? "rate_limit_exceeded"
          : "rate_limiter_unavailable",
    };
  }
  return {
    jsonrpc: "2.0",
    // The gate never parses the request body, so it cannot echo a request id.
    id: null,
    error: { code: -32000, message },
  };
}

/**
 * Express middleware that consumes one token from the caller's bucket for
 * every authenticated request whose method matches `options.methods` (default
 * `POST` for `/mcp`; `GET`/`POST` for `/approve`; `GET` for `/api/audit`).
 *
 * Placement contract: it runs after `requireBearerAuth`, which attaches the
 * verified principal to `request.auth`. The bucket key is built only from
 * verified principal claims (tenant, subject, scope-derived tier); client
 * headers and tool arguments never take part.
 *
 * - No limiter configured (`VALKEY_URL` unset): disabled (development mode).
 * - Unmatched methods: no budget consumed.
 * - Budget exhausted: `429` with `Retry-After` (whole seconds) and an error
 *   body in the configured format (`jsonrpc` or REST), plus an audit event and
 *   — when a database is configured — a durable ledger row subject to the
 *   per-key cooldown window.
 * - Backend unavailable: fail closed — `503` with `Retry-After: 5` and an
 *   `error` audit event. An unreachable limiter is never a free pass.
 */
export function createRateLimitGate(
  options: RateLimitGateOptions,
): (request: Request, response: Response, next: NextFunction) => Promise<void> {
  const methods = new Set(
    (options.methods ?? ["POST"]).map((method) => method.toUpperCase()),
  );
  const ledgerCooldownMs = Math.max(0, options.ledgerCooldownMs ?? 10_000);
  const maxTrackedKeys = Math.max(1, options.maxTrackedKeys ?? 10_000);
  const responseFormat = options.responseFormat ?? "jsonrpc";
  /**
   * Bucket key → epoch ms when the next durable ledger write is allowed.
   * Bounded to `maxTrackedKeys`; expired entries are pruned first and the
   * oldest entries are evicted if the map is still full.
   */
  const ledgerCooldowns = new Map<string, number>();

  const reserveLedgerWrite = (key: string, now: number): boolean => {
    const expiresAt = ledgerCooldowns.get(key);
    if (expiresAt !== undefined && expiresAt > now) {
      return false;
    }
    if (ledgerCooldownMs === 0) {
      ledgerCooldowns.delete(key);
      return true;
    }
    ledgerCooldowns.delete(key);
    if (ledgerCooldowns.size >= maxTrackedKeys) {
      for (const [trackedKey, trackedExpiresAt] of ledgerCooldowns) {
        if (trackedExpiresAt <= now) {
          ledgerCooldowns.delete(trackedKey);
        }
      }
      while (ledgerCooldowns.size >= maxTrackedKeys) {
        const oldestKey = ledgerCooldowns.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        ledgerCooldowns.delete(oldestKey);
      }
    }
    ledgerCooldowns.set(key, now + ledgerCooldownMs);
    return true;
  };

  return async (request, response, next) => {
    const { limiter, auditSink, pool } = options;
    if (limiter === undefined || !methods.has(request.method)) {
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

    const key = rateLimitKey({ tenantId, userId, tier });
    const correlationId = newCorrelationId();
    const actor = principal?.clientId ?? "unknown";

    let decision: RateLimitDecision;
    try {
      decision = await limiter.consume(key);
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
          .json(rateLimitErrorBody(responseFormat, "Rate limiter unavailable"));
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
      // than an unaudited 429. Repeats within the cooldown skip only the
      // global advisory-lock append, not the stderr audit event above.
      if (pool !== undefined) {
        const now = Date.now();
        if (reserveLedgerWrite(key, now)) {
          try {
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
          } catch (error) {
            // Do not suppress the next attempt's ledger write after failure.
            ledgerCooldowns.delete(key);
            throw error;
          }
        }
      }
      response.set("Retry-After", String(decision.retryAfterSeconds ?? 1));
      response
        .status(429)
        .json(rateLimitErrorBody(responseFormat, "Rate limit exceeded"));
      return;
    }

    next();
  };
}
