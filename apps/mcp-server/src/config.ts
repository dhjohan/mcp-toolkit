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
    .default("mcp:status"),
  DATABASE_URL: z
    .string()
    .url("DATABASE_URL must be a valid URL")
    .refine(
      (value) =>
        value.startsWith("postgres://") || value.startsWith("postgresql://"),
      "DATABASE_URL must use the postgres scheme",
    )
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
  };
}
