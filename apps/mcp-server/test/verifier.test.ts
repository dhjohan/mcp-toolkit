import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { OAuthError } from "@modelcontextprotocol/server";

import { createTokenVerifier } from "../src/auth/verifier.js";
import type { AuthConfig } from "../src/config.js";
import { startTestIssuer, type TestIssuer } from "./helpers/oidc.js";

let issuer: TestIssuer;
let config: AuthConfig;

beforeAll(async () => {
  issuer = await startTestIssuer();
  config = {
    issuer: issuer.issuer,
    jwksUri: issuer.jwksUri,
    resourceUrl: issuer.resourceUrl,
    tenantClaim: "tenant_id",
    requiredScope: "mcp:status",
  };
});

afterAll(async () => {
  await issuer.close();
});

describe("createTokenVerifier", () => {
  it("verifies a valid RS256 token and extracts the principal", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign();

    const info = await verifier.verifyAccessToken(token);

    expect(info.tenantId).toBe("tenant-a");
    expect(info.userId).toBe("test-subject");
    expect(info.clientId).toBe("test-client");
    expect(info.scopes).toEqual(["mcp:status"]);
    expect(info.resource).toEqual(new URL(config.resourceUrl));
    expect(typeof info.expiresAt).toBe("number");
  });

  it("verifies a valid ES256 token", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign(undefined, { alg: "ES256" });

    const info = await verifier.verifyAccessToken(token);

    expect(info.tenantId).toBe("tenant-a");
  });

  it("rejects a token signed by a foreign key", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign(undefined, { wrongKey: true });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token issued by the wrong issuer", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ iss: "http://127.0.0.1:1/realms/other" });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token whose audience is not this resource", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ aud: "http://localhost:3000/other" });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects an expired token", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({
      exp: Math.floor(Date.now() / 1000) - 3600,
    });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token without an expiry claim", async () => {
    const verifier = createTokenVerifier(config);
    // requiredClaims:["exp"] rejects tokens that omit exp.
    const token = await issuer.sign({ exp: undefined });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token missing the tenant claim", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ tenant_id: undefined });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token with a blank tenant claim", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ tenant_id: "" });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token without a subject claim", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ sub: undefined });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("rejects a token with a blank subject claim", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ sub: "" });

    await expect(verifier.verifyAccessToken(token)).rejects.toBeInstanceOf(
      OAuthError,
    );
  });

  it("returns no scopes when the token carries none", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ scope: "" });

    const info = await verifier.verifyAccessToken(token);

    expect(info.scopes).toEqual([]);
  });

  it("parses scopes from an scp array", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({
      scope: undefined,
      scp: ["mcp:status", "other"],
    });

    const info = await verifier.verifyAccessToken(token);

    expect(info.scopes).toContain("mcp:status");
    expect(info.scopes).toContain("other");
  });

  it("falls back to client_id then sub for the client identifier", async () => {
    const verifier = createTokenVerifier(config);

    const withClientId = await issuer.sign({
      azp: undefined,
      client_id: "client-from-id",
    });
    const info = await verifier.verifyAccessToken(withClientId);
    expect(info.clientId).toBe("client-from-id");

    const withSub = await issuer.sign({
      azp: undefined,
      client_id: undefined,
      sub: "subject-as-id",
    });
    const subInfo = await verifier.verifyAccessToken(withSub);
    expect(subInfo.clientId).toBe("subject-as-id");
  });

  it("never embeds token material in the error message", async () => {
    const verifier = createTokenVerifier(config);
    const token = await issuer.sign({ tenant_id: undefined });

    const error = await verifier
      .verifyAccessToken(token)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OAuthError);
    expect(String((error as Error).message)).not.toContain(token);
  });
});
