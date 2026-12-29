import { Redis } from "ioredis";

import {
  TokenBucketRateLimiter,
  type ConsumedTokenBucket,
  type RateLimitStore,
  type RateLimiter,
} from "./limiter.js";

/**
 * Atomic token-bucket consume, executed server-side in one script:
 *
 * - `TIME` is read inside the script so the bucket clock is the backend's,
 *   immune to client clock skew.
 * - The read-refill-consume-write cycle (HMGET → refill → HSET → PEXPIRE)
 *   cannot interleave between concurrent requests, so a burst of requests
 *   can never over-consume the bucket.
 * - The key expires after `ttlMs` of idleness; an expired bucket simply
 *   re-enters as full, which is equivalent to a fully refilled bucket.
 */
const CONSUME_TOKEN_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_milli = tonumber(ARGV[2])
local ttl_ms = tonumber(ARGV[3])

local clock = redis.call('TIME')
local now_ms = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)

local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])

if tokens == nil or ts == nil then
  tokens = capacity
  ts = now_ms
end

local elapsed = now_ms - ts
if elapsed > 0 then
  tokens = math.min(capacity, tokens + elapsed * refill_per_milli)
end

local allowed = 0
local retry_after_ms = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry_after_ms = math.ceil((1 - tokens) / refill_per_milli)
  if retry_after_ms < 1 then
    retry_after_ms = 1
  end
end

redis.call('HSET', key, 'tokens', tokens, 'ts', now_ms)
redis.call('PEXPIRE', key, ttl_ms)

return { allowed, math.floor(tokens * 1000), retry_after_ms }
`;

/** Typing for the command registered via `defineCommand` below. */
type ConsumeTokenBucketCommand = (
  key: string,
  capacity: number,
  refillPerMilli: number,
  ttlMs: number,
) => Promise<[number, number, number]>;

class RedisTokenBucketStore implements RateLimitStore {
  /**
   * The client typed to include the script command registered in
   * `createRedisRateLimiter`. It is invoked as a member expression: ioredis
   * installs the command on the instance, so calling a detached reference
   * would lose `this`.
   */
  private readonly client: Redis & {
    consumeTokenBucket: ConsumeTokenBucketCommand;
  };

  constructor(client: Redis) {
    this.client = client as Redis & {
      consumeTokenBucket: ConsumeTokenBucketCommand;
    };
  }

  async consumeToken(
    key: string,
    capacity: number,
    refillPerMilli: number,
    ttlMs: number,
  ): Promise<ConsumedTokenBucket> {
    const result = await this.client.consumeTokenBucket(
      key,
      capacity,
      refillPerMilli,
      ttlMs,
    );
    return {
      allowed: result[0] === 1,
      remainingMilliTokens: Number(result[1]),
      retryAfterMs: Number(result[2]),
    };
  }
}

export type RateLimiterBackend = {
  limiter: RateLimiter;
  /** Releases the underlying connection. */
  close: () => Promise<void>;
};

export type RedisRateLimiterOptions = {
  /** Redis/Valkey connection URL. */
  url: string;
  /** Bucket capacity (burst). */
  capacity: number;
  /** Time across which the bucket refills from empty to full. */
  windowMs: number;
};

/**
 * Builds a rate limiter backed by a real Redis/Valkey server.
 *
 * Commands may queue briefly while the connection is established, so a cold
 * start does not reject the very first request, but every command is bounded:
 * `connectTimeout` caps the dial and `commandTimeout` caps the queue wait plus
 * round trip. Combined with the limiter's fail-closed mapping, an unreachable
 * backend becomes a prompt denial instead of a hang or a silent allow.
 */
export function createRedisRateLimiter(
  options: RedisRateLimiterOptions,
): RateLimiterBackend {
  // ioredis parses `redis://` and `rediss://`; normalize the Valkey alias so
  // `valkey://` deployments connect cleanly and TLS (`rediss://`) is preserved.
  const normalizedUrl = options.url.startsWith("valkey://")
    ? `redis://${options.url.slice("valkey://".length)}`
    : options.url;
  const client = new Redis(normalizedUrl, {
    connectTimeout: 2_000,
    commandTimeout: 2_500,
    maxRetriesPerRequest: 1,
  });
  // Without an error listener an idle disconnect emits an unhandled error.
  // Log metadata only — never the URL or credentials.
  client.on("error", (error) => {
    process.stderr.write(
      `${JSON.stringify({
        event: "valkey_error",
        code: (error as { code?: string }).code ?? "unknown",
        name: error.name,
      })}\n`,
    );
  });
  client.defineCommand("consumeTokenBucket", {
    numberOfKeys: 1,
    lua: CONSUME_TOKEN_SCRIPT,
  });

  const limiter = new TokenBucketRateLimiter(
    new RedisTokenBucketStore(client),
    {
      capacity: options.capacity,
      windowMs: options.windowMs,
    },
  );

  return {
    limiter,
    close: async () => {
      client.disconnect();
    },
  };
}
