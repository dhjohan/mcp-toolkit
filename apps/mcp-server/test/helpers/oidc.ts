import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";

export type TokenClaims = Record<string, unknown>;

export type SignOptions = {
  /** Algorithm to sign with. Defaults to "RS256". */
  alg?: "RS256" | "ES256";
  /** Override the `kid` used to select the JWKS key. */
  kid?: string;
  /** Sign with a key whose public half is absent from the JWKS (foreign signer). */
  wrongKey?: boolean;
};

export type TestIssuer = {
  /** Issuer URL, matching the `iss` claim the tests sign. */
  issuer: string;
  /** JWKS endpoint served locally for signature verification. */
  jwksUri: string;
  /** Resource identifier used as the `aud` claim and expected audience. */
  resourceUrl: string;
  /** Sign a token with default claims overridden by `claims`. */
  sign: (claims?: TokenClaims, options?: SignOptions) => Promise<string>;
  close: () => Promise<void>;
};

const DEFAULT_KID = { RS256: "test-rs", ES256: "test-es" } as const;

async function makeKeyPair(alg: "RS256" | "ES256") {
  const { publicKey, privateKey } = await generateKeyPair(alg);
  const jwk = await exportJWK(publicKey);
  const kid = DEFAULT_KID[alg];
  return {
    alg,
    privateKey,
    publicJwk: { ...jwk, kid, alg, use: "sig" } satisfies JWK,
  };
}

/**
 * Starts a local HTTP server that serves a JWKS document and can sign access
 * tokens with the matching private keys.
 *
 * This is intentionally hermetic: no network, no live Keycloak, and real
 * cryptographic signatures. The same fixture backs unit tests of the verifier
 * and HTTP integration tests of the auth wall.
 */
export async function startTestIssuer(): Promise<TestIssuer> {
  const keys = {
    RS256: await makeKeyPair("RS256"),
    ES256: await makeKeyPair("ES256"),
  };
  // A foreign keypair used only for negative "wrong signature" tests.
  const wrongKeyPair = await makeKeyPair("RS256");

  const jwksDocument = { keys: [keys.RS256.publicJwk, keys.ES256.publicJwk] };

  const httpServer: Server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    // Serve the JWKS document at the well-known location and at the Keycloak
    // `protocol/openid-connect/certs` path, including any realm path prefix, so
    // the URI derived from the issuer resolves correctly.
    if (
      request.method === "GET" &&
      (pathname === "/.well-known/jwks.json" ||
        pathname.endsWith("/protocol/openid-connect/certs"))
    ) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(jwksDocument));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });

  const address = httpServer.address() as AddressInfo | null;
  if (!address) {
    throw new Error("Failed to determine test issuer address");
  }

  const issuer = `http://127.0.0.1:${address.port}/realms/test`;
  const jwksUri = `${issuer}/protocol/openid-connect/certs`;
  const resourceUrl = "http://localhost:3000/mcp";

  const sign: TestIssuer["sign"] = async (claims = {}, options = {}) => {
    const alg = options.alg ?? "RS256";
    const key = options.wrongKey
      ? { privateKey: wrongKeyPair.privateKey, kid: "foreign" }
      : {
          privateKey: keys[alg].privateKey,
          kid: options.kid ?? DEFAULT_KID[alg],
        };

    const now = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      sub: "test-subject",
      azp: "test-client",
      scope: "mcp:status",
      tenant_id: "tenant-a",
      iss: issuer,
      aud: resourceUrl,
      iat: now,
      exp: now + 300,
      ...claims,
    };
    // Drop keys a test explicitly set to undefined so it can omit a default
    // claim (for example an access token with no expiry).
    for (const name of Object.keys(payload)) {
      if (payload[name] === undefined) {
        delete payload[name];
      }
    }

    const builder = new SignJWT(payload).setProtectedHeader({
      alg,
      kid: key.kid,
      typ: "JWT",
    });

    return builder.sign(key.privateKey);
  };

  return {
    issuer,
    jwksUri,
    resourceUrl,
    sign,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
