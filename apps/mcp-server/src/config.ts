import { randomBytes } from "node:crypto";

import { z } from "zod";

const httpUrl = (name: string) =>
  z
    .string()
    .min(1, `${name} is required`)
    .url(`${name} must be an absolute URL`)
    .refine(
      (value) => value.startsWith("http://") || value.startsWith("https://"),
      `${name} must use http(s)`,
    );

const stripTrailingSlash = (value: string) => value.replace(/\/+$/, "");

const ensureTrailingSlash = (value: string) => {
  const url = new URL(value);
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  return url.toString();
};

const hasNoQueryOrFragment = (value: string) => !/[?#]/.test(value);

const configSchema = z.object({
  MCP_RESPONSE_MODE: z.enum(["json", "sse"]).default("json"),
  PORT: z
    .string()
    .regex(/^(0|[1-9]\d{0,4})$/)
    .default("3000")
    .transform(Number)
    .refine((port) => port <= 65535, "PORT must be between 0 and 65535"),
  KEYCLOAK_ISSUER: httpUrl("KEYCLOAK_ISSUER").transform(stripTrailingSlash),
  MCP_RESOURCE_URL: httpUrl("MCP_RESOURCE_URL").transform(stripTrailingSlash),
  OAUTH_JWKS_URI: httpUrl("OAUTH_JWKS_URI").optional(),
  OAUTH_TENANT_CLAIM: z
    .string()
    .trim()
    .min(1, "OAUTH_TENANT_CLAIM must not be empty")
    .default("tenant_id"),
  OAUTH_REQUIRED_SCOPE: z
    .string()
    .trim()
    .min(1, "OAUTH_REQUIRED_SCOPE must not be empty")
    .refine(
      (value) => !/\s/.test(value),
      "OAUTH_REQUIRED_SCOPE must be a single scope",
    )
    .default("mcp:read"),
  DATABASE_URL: z
    .string()
    .url("DATABASE_URL must be a valid URL")
    .refine(
      (value) =>
        value.startsWith("postgres://") || value.startsWith("postgresql://"),
      "DATABASE_URL must use the postgres scheme",
    )
    .optional(),
  DB_POOL_MAX: z
    .string()
    .regex(/^[1-9]\d*$/, "DB_POOL_MAX must be a positive integer")
    .default("5")
    .transform(Number),
  DB_CONNECTION_TIMEOUT_MS: z
    .string()
    .regex(/^[1-9]\d*$/, "DB_CONNECTION_TIMEOUT_MS must be a positive integer")
    .default("5000")
    .transform(Number),
  DB_IDLE_TIMEOUT_MS: z
    .string()
    .regex(/^[1-9]\d*$/, "DB_IDLE_TIMEOUT_MS must be a positive integer")
    .default("30000")
    .transform(Number),
  AUDIT_VERIFY_CACHE_MS: z
    .string()
    .regex(
      /^(0|[1-9]\d*)$/,
      "AUDIT_VERIFY_CACHE_MS must be a non-negative integer",
    )
    .default("0")
    .transform(Number),
  VALKEY_URL: z
    .string()
    .url("VALKEY_URL must be a valid URL")
    .refine(
      (value) =>
        value.startsWith("redis://") ||
        value.startsWith("rediss://") ||
        value.startsWith("valkey://"),
      "VALKEY_URL must use a redis://, rediss://, or valkey:// scheme",
    )
    .optional(),
  RATE_LIMIT_MAX: z
    .string()
    .regex(/^[1-9]\d*$/, "RATE_LIMIT_MAX must be a positive integer")
    .transform(Number)
    .optional(),
  RATE_LIMIT_WINDOW_SECONDS: z
    .string()
    .regex(/^[1-9]\d*$/, "RATE_LIMIT_WINDOW_SECONDS must be a positive integer")
    .transform(Number)
    .optional(),
  APPROVAL_HMAC_SECRET: z
    .string()
    .min(32, "APPROVAL_HMAC_SECRET must be at least 32 characters")
    .optional(),
  APPROVAL_TTL_SECONDS: z
    .string()
    .regex(/^[1-9]\d*$/, "APPROVAL_TTL_SECONDS must be a positive integer")
    .transform(Number)
    .optional(),
  // The approval endpoint is addressed by URL path segments (/approve/<id>),
  // so the base must end with a slash: `new URL(id, base)` drops the final
  // path segment of a base without one. A query or fragment has no meaning in
  // that path join and is rejected outright.
  APPROVAL_BASE_URL: httpUrl("APPROVAL_BASE_URL")
    .refine(
      hasNoQueryOrFragment,
      "APPROVAL_BASE_URL must not include a query or fragment",
    )
    .transform(ensureTrailingSlash)
    .optional(),
});

export type AuthConfig = {
  /** Issuer URL with any trailing slashes removed; matched exactly against the `iss` claim. */
  issuer: string;
  /** JWKS endpoint used to verify token signatures. */
  jwksUri: string;
  /** RFC 8707 resource identifier; also the expected `aud` claim. */
  resourceUrl: string;
  /** Claim that carries the tenant identifier; must be a non-empty string in the token. */
  tenantClaim: string;
  /** Scope required to list and call tools. */
  requiredScope: string;
};

export type RateLimitConfig = {
  /** Redis/Valkey connection URL for the rate-limit bucket. */
  url: string;
  /** Bucket capacity: the burst size, refilled across the window. */
  capacity: number;
  /** Time across which the bucket refills from empty to full. */
  windowMs: number;
};

export type DatabasePoolConfig = {
  /** Maximum clients in the PostgreSQL pool. */
  max: number;
  /** How long to wait for a pooled connection before failing, in ms. */
  connectionTimeoutMillis: number;
  /** How long an idle pooled client is kept before closing, in ms. */
  idleTimeoutMillis: number;
};

export type ApprovalConfig = {
  /**
   * HMAC key protecting the MRTR `requestState`. When unset a per-process
   * random key is used, which is only valid for single-process deployments
   * (a restarted process rejects in-flight approval rounds).
   */
  hmacSecret: string;
  /** How long a minted `requestState` stays valid, in seconds. */
  ttlSeconds: number;
  /**
   * Public base URL of the approval endpoint, if not derived from the
   * resource URL. Always ends with a trailing slash.
   */
  baseUrl?: string;
};

export type AppConfig = {
  host: "127.0.0.1";
  port: number;
  responseMode: "json" | "sse";
  auth: AuthConfig;
  /**
   * PostgreSQL connection for the application role. Optional: when absent,
   * database-backed business tools are not registered (fail closed). In a
   * real deployment this must be a restricted, non-superuser role; migrations
   * run separately with a privileged connection.
   */
  databaseUrl?: string;
  /** PostgreSQL pool tuning; irrelevant when `databaseUrl` is unset. */
  dbPool: DatabasePoolConfig;
  /**
   * TTL in milliseconds for the `/api/audit/verify` result cache. Defaults to
   * `0`, which disables caching while keeping single-flight coalescing.
   */
  auditVerifyCacheMs: number;
  /**
   * Rate-limit backend. Optional: when `VALKEY_URL` is absent, rate limiting is
   * not enforced (development mode). When present, every authenticated POST
   * consumes one token from the caller's bucket and the limiter fails closed
   * if the backend is unreachable.
   */
  rateLimit?: RateLimitConfig;
  /** Approval round-trip settings (Step 6). */
  approval: ApprovalConfig;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = configSchema.safeParse({
    MCP_RESPONSE_MODE: env.MCP_RESPONSE_MODE,
    PORT: env.PORT,
    KEYCLOAK_ISSUER: env.KEYCLOAK_ISSUER,
    MCP_RESOURCE_URL: env.MCP_RESOURCE_URL,
    OAUTH_JWKS_URI: env.OAUTH_JWKS_URI,
    OAUTH_TENANT_CLAIM: env.OAUTH_TENANT_CLAIM,
    OAUTH_REQUIRED_SCOPE: env.OAUTH_REQUIRED_SCOPE,
    DATABASE_URL: env.DATABASE_URL,
    DB_POOL_MAX: env.DB_POOL_MAX,
    DB_CONNECTION_TIMEOUT_MS: env.DB_CONNECTION_TIMEOUT_MS,
    DB_IDLE_TIMEOUT_MS: env.DB_IDLE_TIMEOUT_MS,
    AUDIT_VERIFY_CACHE_MS: env.AUDIT_VERIFY_CACHE_MS,
    VALKEY_URL: env.VALKEY_URL,
    RATE_LIMIT_MAX: env.RATE_LIMIT_MAX,
    RATE_LIMIT_WINDOW_SECONDS: env.RATE_LIMIT_WINDOW_SECONDS,
    APPROVAL_HMAC_SECRET: env.APPROVAL_HMAC_SECRET,
    APPROVAL_TTL_SECONDS: env.APPROVAL_TTL_SECONDS,
    APPROVAL_BASE_URL: env.APPROVAL_BASE_URL,
  });

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<env>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Refusing to start with invalid configuration: ${issues}`);
  }

  const parsed = result.data;
  const issuer = parsed.KEYCLOAK_ISSUER;

  return {
    // Authentication is mandatory and always on. The loopback-only bind stays
    // until a separately reviewed change widens it.
    host: "127.0.0.1",
    port: parsed.PORT,
    responseMode: parsed.MCP_RESPONSE_MODE,
    auth: {
      issuer,
      jwksUri:
        parsed.OAUTH_JWKS_URI ?? `${issuer}/protocol/openid-connect/certs`,
      resourceUrl: parsed.MCP_RESOURCE_URL,
      tenantClaim: parsed.OAUTH_TENANT_CLAIM,
      requiredScope: parsed.OAUTH_REQUIRED_SCOPE,
    },
    databaseUrl: parsed.DATABASE_URL,
    dbPool: {
      max: parsed.DB_POOL_MAX,
      connectionTimeoutMillis: parsed.DB_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: parsed.DB_IDLE_TIMEOUT_MS,
    },
    auditVerifyCacheMs: parsed.AUDIT_VERIFY_CACHE_MS,
    rateLimit: parsed.VALKEY_URL
      ? {
          url: parsed.VALKEY_URL,
          capacity: parsed.RATE_LIMIT_MAX ?? 60,
          windowMs: (parsed.RATE_LIMIT_WINDOW_SECONDS ?? 60) * 1000,
        }
      : undefined,
    approval: {
      // A per-process random key is safe for a single-process demo; a
      // multi-process deployment must configure a shared secret.
      hmacSecret:
        parsed.APPROVAL_HMAC_SECRET ?? randomBytes(32).toString("hex"),
      ttlSeconds: parsed.APPROVAL_TTL_SECONDS ?? 300,
      baseUrl: parsed.APPROVAL_BASE_URL,
    },
  };
}
