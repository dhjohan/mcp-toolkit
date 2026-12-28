/**
 * Rate-limit contract shared by the HTTP gate and its backends.
 *
 * The limiter depends only on the tiny {@link RateLimitStore} interface, so the
 * core logic is unit-testable with an in-memory fake; production wires a real
 * ioredis client (see `redis.ts`).
 *
 * Fail-closed: if the backing store cannot be reached, `consume` rejects with
 * {@link RateLimitBackendError} rather than allowing the request through. An
 * unavailable rate limiter must never become a free pass.
 */

/** Result of one atomic token-bucket consume. */
export type ConsumedTokenBucket = {
  /** Whether a token was available and consumed. */
  allowed: boolean;
  /**
   * Remaining tokens scaled by 1000 (milli-tokens) so backends can return an
   * integer without losing sub-token refill precision.
   */
  remainingMilliTokens: number;
  /** When denied: milliseconds until the next token becomes available. */
  retryAfterMs: number;
};

/**
 * Minimal atomic bucket operation the limiter needs from its backend.
 *
 * Implementations must perform the read-refill-consume-write cycle as a single
 * server-side operation (e.g. a Lua script) so concurrent requests can never
 * over-consume the bucket.
 */
export interface RateLimitStore {
  /**
   * Atomically consumes one token from the bucket at `key`, first refilling it
   * by `refillPerMilli` tokens per millisecond of elapsed time (capped at
   * `capacity`). The backend expires the key after `ttlMs` of idleness.
   */
  consumeToken(
    key: string,
    capacity: number,
    refillPerMilli: number,
    ttlMs: number,
  ): Promise<ConsumedTokenBucket>;
}

export type RateLimitDecision = {
  allowed: boolean;
  /** Configured bucket capacity. */
  limit: number;
  /** Whole tokens left in the bucket after this call. */
  remaining: number;
  /** When denied: whole seconds (>= 1) until the next token is available. */
  retryAfterSeconds?: number;
};

/** The rate-limit backend is unavailable. Fail closed. */
export class RateLimitBackendError extends Error {
  constructor(
    message = "Rate limiter backend is unavailable",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RateLimitBackendError";
  }
}

/** A component that decides whether a keyed request is allowed. */
export interface RateLimiter {
  consume(key: string): Promise<RateLimitDecision>;
}

/** Coarse privilege tier derived from the verified principal's scopes. */
export type RateLimitTier = "read" | "write" | "approve";

/**
 * Scope-to-tier mapping, highest tier first: a principal holding several
 * known scopes is limited in the highest tier it can reach. Scopes that are
 * not listed never map to a higher tier than the baseline.
 */
const TIER_BY_SCOPE: readonly {
  scope: string;
  tier: RateLimitTier;
}[] = [
  { scope: "mcp:approve", tier: "approve" },
  { scope: "mcp:write", tier: "write" },
  { scope: "mcp:read", tier: "read" },
];

/**
 * Derives the rate-limit tier from the verified principal's scopes. Callers
 * holding none of the known scopes (today's read-only callers) are limited at
 * the baseline `read` tier.
 */
export function tierFromScopes(scopes: readonly string[]): RateLimitTier {
  for (const { scope, tier } of TIER_BY_SCOPE) {
    if (scopes.includes(scope)) {
      return tier;
    }
  }
  return "read";
}

export type RateLimitKeyParts = {
  tenantId: string;
  userId: string;
  tier: RateLimitTier;
};

/**
 * Canonical rate-limit key, built only from verified principal claims. Client
 * headers and tool arguments never take part.
 */
export function rateLimitKey({
  tenantId,
  userId,
  tier,
}: RateLimitKeyParts): string {
  // Escape each component so a `:` or `%` inside a tenant or user id cannot
  // forge another principal's key. Ordinary ids are unchanged.
  return `rl:${encodeURIComponent(tenantId)}:${encodeURIComponent(userId)}:${tier}`;
}

export type TokenBucketRateLimiterOptions = {
  /** Bucket capacity: the burst size. */
  capacity: number;
  /** Time across which the bucket refills from empty to full. */
  windowMs: number;
};

/**
 * Token-bucket limiter: the bucket starts full, each consume takes one token,
 * and the bucket refills continuously across the configured window. This gives
 * a hard burst bound (`capacity`) plus a sustained rate of
 * `capacity / windowMs`, and never requires an exact first-request window
 * anchor the way a fixed window does.
 */
export class TokenBucketRateLimiter implements RateLimiter {
  private readonly refillPerMilli: number;

  constructor(
    private readonly store: RateLimitStore,
    private readonly options: TokenBucketRateLimiterOptions,
  ) {
    this.refillPerMilli = options.capacity / options.windowMs;
  }

  async consume(key: string): Promise<RateLimitDecision> {
    let bucket: ConsumedTokenBucket;
    try {
      bucket = await this.store.consumeToken(
        key,
        this.options.capacity,
        this.refillPerMilli,
        this.options.windowMs,
      );
    } catch (error) {
      // Map any backend failure to an explicit fail-closed error; never let an
      // unreachable limiter degrade into "allow". The cause is kept for
      // server-side diagnosis but the message stays generic (it is what
      // reaches the 503 response).
      throw new RateLimitBackendError(undefined, { cause: error });
    }

    return {
      allowed: bucket.allowed,
      limit: this.options.capacity,
      remaining: Math.floor(bucket.remainingMilliTokens / 1000),
      retryAfterSeconds: bucket.allowed
        ? undefined
        : Math.max(1, Math.ceil(bucket.retryAfterMs / 1000)),
    };
  }
}
