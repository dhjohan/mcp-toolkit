/**
 * Secret and PII redaction applied before tool output reaches a model, and
 * before anything sensitive is written to an audit event or log.
 *
 * Design rules:
 *
 * - Redaction is total: a match is replaced with a fixed placeholder, never a
 *  partial or reversible transformation.
 * - Fail closed: if redaction cannot complete for a string, the entire string
 *  is replaced with the placeholder. Unredactable content is never emitted.
 * - Patterns are bounded and avoid nested quantifiers to prevent ReDoS.
 * - Order matters: secrets are redacted before PII so a credential-bearing
 *  connection string is consumed before the email/IPv4 rules can see it.
 *
 * Deliberate exclusions: credit-card, phone, and national-ID patterns are NOT
 * in the default set. This tool's outputs carry opaque UUID identifiers and
 * ISO timestamps, and digit-group patterns produce false positives against
 * them (a UUID fragment can pass a Luhn check). Email and IPv4 are high-signal
 * and low-false-positive, so they are on by default; the excluded patterns can
 * be added later behind configuration once tuned against real data.
 */

/** Placeholder substituted for any redacted span or a fail-closed string. */
export const REDACTED = "[REDACTED]";

type Rule = { readonly name: string; readonly pattern: RegExp };

/**
 * Secret patterns, applied first. Each is a bounded regex with no nested
 * quantifiers. The `g` flag is required for global replacement.
 */
const SECRET_RULES: readonly Rule[] = [
  {
    name: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    // scheme://user:password@host — catch database/API connection strings.
    name: "connection_string",
    pattern: /\b[a-z][a-z0-9+.-]{1,32}:\/\/[^\s/:@]+:[^\s/@]+@[^\s]+/gi,
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    name: "bearer_token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  },
  {
    name: "basic_auth",
    pattern: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  },
  {
    name: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    name: "stripe_key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  },
  { name: "aws_access_key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  {
    name: "google_oauth_token",
    pattern: /\bya29\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
];

/**
 * PII patterns, applied after secrets. Conservative on purpose: opaque
 * identifiers (UUIDs), ISO timestamps, and version strings must survive
 * untouched so pagination cursors and IDs are never corrupted.
 */
const PII_RULES: readonly Rule[] = [
  {
    name: "email",
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  },
  {
    name: "ipv4",
    pattern:
      /\b(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}\b/g,
  },
];

function applyRules(input: string, rules: readonly Rule[]): string {
  let output = input;
  for (const rule of rules) {
    output = output.replace(rule.pattern, REDACTED);
  }
  return output;
}

/**
 * Redacts secrets and PII from a single string. Fail-closed: any unexpected
 * error yields the placeholder rather than the original content.
 */
export function redactText(input: string): string {
  try {
    return applyRules(applyRules(input, SECRET_RULES), PII_RULES);
  } catch {
    return REDACTED;
  }
}

/**
 * Recursively redacts every string leaf of a structured value (objects,
 * arrays, strings). Non-string primitives pass through unchanged and the
 * structure and types are preserved, so the result is the same type as the
 * input. Keys are left intact (they are field names, not data).
 */
export function redactStructured<T>(value: T): T {
  return redactValue(value) as T;
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      result[key] = redactValue(item);
    }
    return result;
  }
  return value;
}
