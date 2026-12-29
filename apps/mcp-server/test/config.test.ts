import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";

const REQUIRED_ENV = {
  KEYCLOAK_ISSUER: "http://localhost:8080/realms/mcp",
  MCP_RESOURCE_URL: "http://localhost:3000/mcp",
};

describe("loadConfig", () => {
  it("loads a valid configuration with defaults", () => {
    const config = loadConfig({ ...REQUIRED_ENV });

    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3000);
    expect(config.responseMode).toBe("json");
    expect(config.auth).toEqual({
      issuer: "http://localhost:8080/realms/mcp",
      jwksUri: "http://localhost:8080/realms/mcp/protocol/openid-connect/certs",
      resourceUrl: "http://localhost:3000/mcp",
      tenantClaim: "tenant_id",
      requiredScope: "mcp:read",
    });
  });

  it("refuses to start without KEYCLOAK_ISSUER", () => {
    expect(() =>
      loadConfig({ MCP_RESOURCE_URL: REQUIRED_ENV.MCP_RESOURCE_URL }),
    ).toThrow(/KEYCLOAK_ISSUER/);
  });

  it("refuses to start without MCP_RESOURCE_URL", () => {
    expect(() =>
      loadConfig({ KEYCLOAK_ISSUER: REQUIRED_ENV.KEYCLOAK_ISSUER }),
    ).toThrow(/MCP_RESOURCE_URL/);
  });

  it("rejects non-URL issuer and resource values", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, KEYCLOAK_ISSUER: "not-a-url" }),
    ).toThrow(/KEYCLOAK_ISSUER/);
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, MCP_RESOURCE_URL: "localhost:3000/mcp" }),
    ).toThrow(/MCP_RESOURCE_URL/);
  });

  it("rejects a blank tenant claim", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, OAUTH_TENANT_CLAIM: "   " }),
    ).toThrow(/OAUTH_TENANT_CLAIM/);
  });

  it("rejects a required scope containing whitespace", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, OAUTH_REQUIRED_SCOPE: "mcp status" }),
    ).toThrow(/OAUTH_REQUIRED_SCOPE/);
  });

  it("strips trailing slashes from issuer and resource", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      KEYCLOAK_ISSUER: "http://localhost:8080/realms/mcp/",
      MCP_RESOURCE_URL: "http://localhost:3000/mcp/",
    });

    expect(config.auth.issuer).toBe("http://localhost:8080/realms/mcp");
    expect(config.auth.resourceUrl).toBe("http://localhost:3000/mcp");
    expect(config.auth.jwksUri).toBe(
      "http://localhost:8080/realms/mcp/protocol/openid-connect/certs",
    );
  });

  it("honors an explicit JWKS URI override", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      OAUTH_JWKS_URI: "https://keys.example.com/jwks.json",
    });

    expect(config.auth.jwksUri).toBe("https://keys.example.com/jwks.json");
  });

  it("fails closed with a readable message instead of a raw schema dump", () => {
    expect(() => loadConfig({})).toThrow(
      /Refusing to start with invalid configuration/,
    );
  });
});

describe("database pool and audit verification configuration", () => {
  it("applies pool tuning defaults and disables the verify cache", () => {
    const config = loadConfig({ ...REQUIRED_ENV });

    expect(config.dbPool).toEqual({
      max: 5,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    });
    expect(config.auditVerifyCacheMs).toBe(0);
  });

  it("honors explicit pool tuning and cache TTL overrides", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      DB_POOL_MAX: "12",
      DB_CONNECTION_TIMEOUT_MS: "1500",
      DB_IDLE_TIMEOUT_MS: "45000",
      AUDIT_VERIFY_CACHE_MS: "5000",
    });

    expect(config.dbPool).toEqual({
      max: 12,
      connectionTimeoutMillis: 1_500,
      idleTimeoutMillis: 45_000,
    });
    expect(config.auditVerifyCacheMs).toBe(5_000);
  });

  it("rejects invalid pool and cache values", () => {
    for (const override of [
      { DB_POOL_MAX: "0" },
      { DB_POOL_MAX: "1.5" },
      { DB_CONNECTION_TIMEOUT_MS: "0" },
      { DB_CONNECTION_TIMEOUT_MS: "abc" },
      { DB_IDLE_TIMEOUT_MS: "-1" },
      { AUDIT_VERIFY_CACHE_MS: "-1" },
      { AUDIT_VERIFY_CACHE_MS: "1.5" },
    ]) {
      expect(() => loadConfig({ ...REQUIRED_ENV, ...override })).toThrow(
        /Refusing to start with invalid configuration/,
      );
    }
  });
});

describe("rate limit configuration", () => {
  it("leaves rate limiting off when VALKEY_URL is absent", () => {
    const config = loadConfig({ ...REQUIRED_ENV });

    expect(config.rateLimit).toBeUndefined();
  });

  it("applies the default budget when only VALKEY_URL is set", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      VALKEY_URL: "valkey://localhost:6379",
    });

    expect(config.rateLimit).toEqual({
      url: "valkey://localhost:6379",
      capacity: 60,
      windowMs: 60_000,
    });
  });

  it("honors explicit budget overrides", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      VALKEY_URL: "redis://localhost:6379",
      RATE_LIMIT_MAX: "120",
      RATE_LIMIT_WINDOW_SECONDS: "30",
    });

    expect(config.rateLimit).toEqual({
      url: "redis://localhost:6379",
      capacity: 120,
      windowMs: 30_000,
    });
  });

  it("accepts rediss for TLS-terminated backends", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      VALKEY_URL: "rediss://localhost:6379",
    });

    expect(config.rateLimit?.url).toBe("rediss://localhost:6379");
  });

  it("rejects a VALKEY_URL with an unsupported scheme", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, VALKEY_URL: "http://localhost:6379" }),
    ).toThrow(/VALKEY_URL/);
  });

  it("rejects a non-URL VALKEY_URL", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, VALKEY_URL: "localhost:6379" }),
    ).toThrow(/VALKEY_URL/);
  });

  it("rejects a non-integer RATE_LIMIT_MAX", () => {
    expect(() =>
      loadConfig({
        ...REQUIRED_ENV,
        VALKEY_URL: "valkey://localhost:6379",
        RATE_LIMIT_MAX: "60.5",
      }),
    ).toThrow(/RATE_LIMIT_MAX/);
  });

  it("rejects a zero or negative RATE_LIMIT_WINDOW_SECONDS", () => {
    expect(() =>
      loadConfig({
        ...REQUIRED_ENV,
        VALKEY_URL: "valkey://localhost:6379",
        RATE_LIMIT_WINDOW_SECONDS: "0",
      }),
    ).toThrow(/RATE_LIMIT_WINDOW_SECONDS/);
  });
});

describe("approval configuration", () => {
  it("defaults to a per-process random secret and a five-minute TTL", () => {
    const config = loadConfig({ ...REQUIRED_ENV });

    expect(config.approval.hmacSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(config.approval.ttlSeconds).toBe(300);
    expect(config.approval.baseUrl).toBeUndefined();
  });

  it("uses a different random secret per load", () => {
    const first = loadConfig({ ...REQUIRED_ENV });
    const second = loadConfig({ ...REQUIRED_ENV });

    expect(first.approval.hmacSecret).not.toBe(second.approval.hmacSecret);
  });

  it("honors explicit approval settings", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      APPROVAL_HMAC_SECRET: "shared-secret-0123456789abcdef012345",
      APPROVAL_TTL_SECONDS: "120",
      APPROVAL_BASE_URL: "https://guard.example.com/approve/",
    });

    expect(config.approval).toEqual({
      hmacSecret: "shared-secret-0123456789abcdef012345",
      ttlSeconds: 120,
      baseUrl: "https://guard.example.com/approve/",
    });
  });

  it("normalizes APPROVAL_BASE_URL to end with a trailing slash", () => {
    // The approval URL is built by joining the base with the proposal id;
    // a missing trailing slash would drop the final path segment.
    const config = loadConfig({
      ...REQUIRED_ENV,
      APPROVAL_BASE_URL: "https://guard.example.com/approve",
    });

    expect(config.approval.baseUrl).toBe("https://guard.example.com/approve/");
  });

  it("leaves a configured trailing slash untouched", () => {
    const config = loadConfig({
      ...REQUIRED_ENV,
      APPROVAL_BASE_URL: "https://guard.example.com/approve/",
    });

    expect(config.approval.baseUrl).toBe("https://guard.example.com/approve/");
  });

  it("rejects APPROVAL_BASE_URL with a query string or fragment", () => {
    for (const value of [
      "https://guard.example.com/approve?tenant=a",
      "https://guard.example.com/approve#review",
    ]) {
      expect(() =>
        loadConfig({ ...REQUIRED_ENV, APPROVAL_BASE_URL: value }),
      ).toThrow(/APPROVAL_BASE_URL/);
    }
  });

  it("rejects a secret shorter than 32 characters", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, APPROVAL_HMAC_SECRET: "too-short" }),
    ).toThrow(/APPROVAL_HMAC_SECRET/);
  });

  it("rejects a non-positive TTL and a non-http base URL", () => {
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, APPROVAL_TTL_SECONDS: "0" }),
    ).toThrow(/APPROVAL_TTL_SECONDS/);
    expect(() =>
      loadConfig({ ...REQUIRED_ENV, APPROVAL_BASE_URL: "ftp://example.com" }),
    ).toThrow(/APPROVAL_BASE_URL/);
  });
});
