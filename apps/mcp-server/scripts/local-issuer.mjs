/**
 * Ephemeral in-memory OIDC issuer for local scripts: an RS256 keypair held
 * only in process memory plus a loopback JWKS endpoint, mirroring
 * `test/helpers/oidc.ts` without test dependencies. Every call generates a
 * fresh key; nothing is persisted, printed, or reused across runs.
 */

import { createServer } from "node:http";

import { exportJWK, generateKeyPair, SignJWT } from "jose";

/**
 * Starts the local issuer.
 *
 * @param {{ tokenTtlSeconds?: number }} options
 * @returns {Promise<{
 *   issuer: string,
 *   jwksUri: string,
 *   sign: (claims: Record<string, unknown>, audience: string) => Promise<string>,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startIssuer(options = {}) {
  const tokenTtlSeconds = options.tokenTtlSeconds ?? 600;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: "local-rs",
    alg: "RS256",
    use: "sig",
  };
  const jwksDocument = { keys: [publicJwk] };

  const httpServer = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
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
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const { port } = httpServer.address();
  const issuer = `http://127.0.0.1:${port}/realms/local`;

  const sign = async (claims, audience) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      azp: claims.sub,
      scope: "mcp:read",
      tenant_id: "unset",
      iss: issuer,
      aud: audience,
      iat: now,
      exp: now + tokenTtlSeconds,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "local-rs", typ: "JWT" })
      .sign(privateKey);
  };

  return {
    issuer,
    jwksUri: `${issuer}/protocol/openid-connect/certs`,
    sign,
    close: () =>
      new Promise((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
