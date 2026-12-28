import { createHash } from "node:crypto";

/**
 * JSON Canonicalization Scheme (RFC 8785) plus the argument-binding hash used
 * by the approval flow.
 *
 * Canonical JSON is the single serialization used for every security-relevant
 * hash in this repo: the approval `canonicalArgsHash` here and the audit-chain
 * row hash later. One scheme means a value that hashes equal in one place
 * hashes equal in the other.
 *
 * Rules, per RFC 8785 (I-JSON input only):
 *
 * - No whitespace.
 * - Strings and property names use ECMAScript `JSON.stringify` escaping.
 * - Numbers use ECMAScript number serialization (`-0` becomes `0`).
 * - Object properties are sorted recursively by UTF-16 code units.
 * - Arrays keep their order.
 *
 * Input outside I-JSON (NaN, Infinity, undefined, functions, symbols,
 * BigInt, lone surrogates, non-plain objects, cycles) is rejected rather than
 * coerced: a value that has no canonical form must never silently acquire
 * one.
 */

/** Input is not representable as canonical I-JSON. */
export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalizationError";
  }
}

/** True when every surrogate in the string is part of a valid pair. */
function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function canonicalString(value: string): string {
  if (!isWellFormedUnicode(value)) {
    throw new CanonicalizationError(
      "String contains a lone surrogate and has no canonical form",
    );
  }
  return JSON.stringify(value);
}

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new CanonicalizationError(
      "NaN and Infinity are not permitted in canonical JSON",
    );
  }
  // ECMAScript serialization, including -0 -> "0" and exponent thresholds.
  return JSON.stringify(value);
}

/**
 * Serializes a JSON value to its RFC 8785 canonical form.
 *
 * @throws {CanonicalizationError} when the value is outside I-JSON.
 */
export function canonicalize(value: unknown): string {
  return serialize(value, new Set<object>());
}

function serialize(value: unknown, path: Set<object>): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return canonicalNumber(value);
    case "string":
      return canonicalString(value);
    case "object":
      break;
    default:
      throw new CanonicalizationError(
        `Values of type ${typeof value} have no canonical JSON form`,
      );
  }

  const object = value as object;
  if (path.has(object)) {
    throw new CanonicalizationError("Circular reference has no canon form");
  }
  path.add(object);
  try {
    if (Array.isArray(object)) {
      // An index loop (not map) so a sparse array hole hits the explicit
      // undefined path instead of being silently skipped.
      const serialized: string[] = [];
      for (let index = 0; index < object.length; index += 1) {
        serialized.push(serialize(object[index], path));
      }
      return `[${serialized.join(",")}]`;
    }

    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CanonicalizationError("Only plain objects are canonical JSON");
    }

    const record = object as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const members = keys.map(
      (key) => `${canonicalString(key)}:${serialize(record[key], path)}`,
    );
    return `{${members.join(",")}}`;
  } finally {
    path.delete(object);
  }
}

/** The identity a proposal or approval is bound to. */
export type CanonicalArgsInput = {
  /** Tenant from the verified principal. */
  tenantId: string;
  /** MCP tool name. */
  toolName: string;
  /** Validated tool arguments. */
  args: unknown;
};

/**
 * SHA-256 (lowercase hex) of the canonical `{ tenantId, toolName, args }`.
 *
 * Binding all three means an approval cannot be replayed against another
 * tenant, another tool, or swapped arguments: any change produces a
 * different hash and fails the Phase C re-check.
 */
export function canonicalArgsHash(input: CanonicalArgsInput): string {
  const canonical = canonicalize({
    tenantId: input.tenantId,
    toolName: input.toolName,
    args: input.args,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
