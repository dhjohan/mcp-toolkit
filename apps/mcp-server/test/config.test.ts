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
      requiredScope: "mcp:status",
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
