import type { AuthInfo } from "@modelcontextprotocol/server";
import { Router, type Request, type Response } from "express";
import type { Pool } from "pg";
import * as z from "zod/v4";

import { hasScope, tenantFromPrincipal } from "../auth/principal.js";
import { MCP_AUDIT_SCOPE } from "../auth/scopes.js";
import { sendInsufficientScope } from "../auth/scope-gate.js";
import { restErrorHandler } from "../http/rest-errors.js";
import { redactStructured } from "../redact/redact.js";
import { AUDIT_EVENT_COLUMNS, type AuditEventRow } from "./ledger.js";
import {
  readChainTip,
  verifyAuditChain,
  type ChainVerificationResult,
} from "./verify.js";

/**
 * Audit read API (Step 7), mounted at `/api/audit` behind the same bearer
 * wall as `/mcp` and only when `DATABASE_URL` is set.
 *
 * Every route requires `mcp:audit` (`403 insufficient_scope` otherwise) and
 * reads only the verified principal's tenant: event queries are tenant-
 * pinned server-side, and the `tenant` parameter is not accepted at all (a
 * strict query schema answers it with 400). Cross-tenant audit reads are not
 * offered.
 *
 * - `GET /verify` walks the whole chain and recomputes every hash. It scans
 *   the full table (documented cost) and mutates nothing.
 * - `GET /head` returns the current chain tip so an off-system witness can
 *   detect tail truncation, which the table alone cannot reveal.
 * - `GET /events` lists the principal's own events, newest-chain-order
 *   (`seq_id` ASC) with optional tool name and `seq_id` bounds.
 *
 * The router never echoes request values into error bodies beyond the fixed
 * shapes below; stored data was redacted at write time and is redacted again
 * on the way out (defense in depth).
 */

export type AuditRouterOptions = {
  pool: Pool;
  /** RFC 9728 metadata URL advertised in 403 challenges. */
  resourceMetadataUrl: string;
  /**
   * TTL in milliseconds for a successful verification result. `0` (default)
   * disables caching so sequential callers always see a fresh scan; concurrent
   * callers still share one in-flight scan.
   */
  verifyCacheTtlMs?: number;
};

/** Maximum events returned by one `/events` call. */
const EVENTS_LIMIT_MAX = 200;
/** Default events returned by one `/events` call. */
const EVENTS_LIMIT_DEFAULT = 50;

const eventsQuerySchema = z
  .object({
    /** Exact tool name filter. */
    tool: z.string().min(1).max(200).optional(),
    /** Inclusive lower bound on `seq_id`. */
    from: z.coerce
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
    /** Inclusive upper bound on `seq_id`. */
    to: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    /** Page size, 1..200. */
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(EVENTS_LIMIT_MAX)
      .default(EVENTS_LIMIT_DEFAULT),
  })
  // Strict on purpose: an unexpected `tenant` parameter (or anything else)
  // is a 400, making "tenant is always the principal's" explicit on the wire.
  .strict()
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      query.from <= query.to,
    { message: "from must be less than or equal to to" },
  );

function principalOf(request: Request): AuthInfo | undefined {
  return (request as Request & { auth?: AuthInfo }).auth;
}

/** One event as served by `/events`; BIGINTs are safe JS numbers here. */
type AuditEventView = {
  seqId: number;
  eventId: string;
  /** UTC epoch microseconds (safe as a number until ~year 2255). */
  occurredAtUs: number;
  tenantId: string;
  actorUserId: string;
  clientId: string;
  toolName: string;
  sanitizedArgs: unknown;
  policyDecision: string;
  redactedCount: number;
  proposalId: string | null;
  approverId: string | null;
  latencyMs: number | null;
  prevHash: string;
  rowHash: string;
};

function eventView(row: AuditEventRow): AuditEventView {
  return {
    seqId: Number(row.seq_id),
    eventId: row.event_id,
    occurredAtUs: Number(row.occurred_at_us),
    tenantId: row.tenant_id,
    actorUserId: row.actor_user_id,
    clientId: row.client_id,
    toolName: row.tool_name,
    sanitizedArgs: row.sanitized_args,
    policyDecision: row.policy_decision,
    redactedCount: row.redacted_count,
    proposalId: row.proposal_id,
    approverId: row.approver_id,
    latencyMs: row.latency_ms,
    prevHash: row.prev_hash,
    rowHash: row.row_hash,
  };
}

export function createAuditRouter(options: AuditRouterOptions): Router {
  const router = Router();
  const verifyCacheTtlMs = Math.max(0, options.verifyCacheTtlMs ?? 0);
  let inFlight: Promise<ChainVerificationResult> | null = null;
  let cached: { value: ChainVerificationResult; expiresAt: number } | null =
    null;

  const verifyChainCoalesced = (): Promise<ChainVerificationResult> => {
    if (
      verifyCacheTtlMs > 0 &&
      cached !== null &&
      cached.expiresAt > Date.now()
    ) {
      return Promise.resolve(cached.value);
    }
    if (inFlight !== null) {
      return inFlight;
    }
    const scan = verifyAuditChain(options.pool).then((value) => {
      // PROTOCOL.md: "a failed verification is never cached." Only a valid
      // verdict is cached; a failed scan clears any stale entry so a restored
      // chain is observed immediately instead of after the TTL.
      if (verifyCacheTtlMs > 0 && value.valid) {
        cached = { value, expiresAt: Date.now() + verifyCacheTtlMs };
      } else if (!value.valid) {
        cached = null;
      }
      return value;
    });
    inFlight = scan.finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  router.get("/verify", async (request: Request, response: Response) => {
    const principal = principalOf(request);
    if (!hasScope(principal, MCP_AUDIT_SCOPE)) {
      sendInsufficientScope(
        response,
        MCP_AUDIT_SCOPE,
        options.resourceMetadataUrl,
      );
      return;
    }

    const result = await verifyChainCoalesced();
    response.status(200).json(result);
  });

  router.get("/head", async (request: Request, response: Response) => {
    const principal = principalOf(request);
    if (!hasScope(principal, MCP_AUDIT_SCOPE)) {
      sendInsufficientScope(
        response,
        MCP_AUDIT_SCOPE,
        options.resourceMetadataUrl,
      );
      return;
    }

    const tip = await readChainTip(options.pool);
    response
      .status(200)
      .json({ seqId: tip?.seqId ?? null, rowHash: tip?.rowHash ?? null });
  });

  router.get("/events", async (request: Request, response: Response) => {
    const principal = principalOf(request);
    if (!hasScope(principal, MCP_AUDIT_SCOPE)) {
      sendInsufficientScope(
        response,
        MCP_AUDIT_SCOPE,
        options.resourceMetadataUrl,
      );
      return;
    }

    const parsed = eventsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      response.status(400).json({
        error: "invalid_request",
        error_description:
          "Accepted parameters: tool, from, to, limit (see docs/PROTOCOL.md); tenant is not accepted",
      });
      return;
    }
    const query = parsed.data;

    // Tenant is always the verified principal's; it is never taken from the
    // request. Fetch one extra row to answer `hasMore` without a second query.
    const result = await options.pool.query<AuditEventRow>(
      `SELECT ${AUDIT_EVENT_COLUMNS} FROM audit.audit_events
        WHERE tenant_id = $1
          AND ($2::text IS NULL OR tool_name = $2)
          AND ($3::bigint IS NULL OR seq_id >= $3)
          AND ($4::bigint IS NULL OR seq_id <= $4)
        ORDER BY seq_id ASC
        LIMIT $5`,
      [
        tenantFromPrincipal(principal),
        query.tool ?? null,
        query.from ?? null,
        query.to ?? null,
        query.limit + 1,
      ],
    );
    const rows = result.rows;
    const hasMore = rows.length > query.limit;
    const events = rows.slice(0, query.limit).map(eventView);

    response.status(200).json(redactStructured({ events, hasMore }));
  });

  // Keep REST error answers out of the app-wide JSON-RPC envelope.
  router.use(restErrorHandler);

  return router;
}
