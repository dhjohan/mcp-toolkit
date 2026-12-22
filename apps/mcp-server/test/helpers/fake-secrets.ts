/**
 * Intentionally fake, secret-shaped values for the redaction test suite.
 *
 * Every value is assembled from fragments at runtime so that no contiguous
 * secret literal ever appears in source. The repository's secret scanner
 * (gitleaks) matches contiguous patterns and must stay fully effective on all
 * real code, so test fixtures must not trip it — we adapt the fixtures rather
 * than weaken the scanner. None of these are real credentials and none may
 * ever be used as such.
 */

const b64url = (value: string): string =>
  Buffer.from(value, "utf8").toString("base64url");

const join = (separator: string, ...parts: string[]): string =>
  parts.join(separator);

export const fakeSecrets = {
  /** Syntactically valid RS256 JWT shape: header.payload.signature. */
  jwt: (): string =>
    join(
      ".",
      b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })),
      b64url(JSON.stringify({ sub: "test-subject", name: "Test" })),
      b64url("signature-signature-signature"),
    ),
  bearer: (): string => join(" ", "Bearer", "abc123def456ghi789jkl012"),
  basic: (): string => join(" ", "Basic", "dXNlcjpwYXNzd29yZA"),
  connectionString: (): string =>
    join("", "postgres://", "admin", ":", "s3cret", "@db.example.com:5432/app"),
  privateKey: (): string =>
    join(
      "\n",
      join(" ", "-----BEGIN", "RSA", "PRIVATE", "KEY-----"),
      "THIS_IS_A_FAKE_KEY_BODY",
      join(" ", "-----END", "RSA", "PRIVATE", "KEY-----"),
    ),
  githubToken: (): string =>
    join("", "ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"),
  stripeKey: (): string => join("", "sk_live_", "51Hw9nK3mP2qR4t6V8x0Z2b4"),
  awsAccessKey: (): string => join("", "AKIA", "IOSFODNN7EXAMPLE"),
  googleApiKey: (): string =>
    join("", "AIza", "SyD9q8w7e6r5t4y3u2i1o0p9a8s7d6f5g4x"),
  slackToken: (): string => join("", "xoxb-", "1234567890abcdef"),
  googleOauthToken: (): string =>
    join("", "ya29.", "a1a2b3c4d5e6f7g8h9i0", ".j1k2l3m4n5o6p7q8r9s0"),
} as const;
