import { randomBytes } from "node:crypto";

/**
 * Generates an opaque correlation identifier for audit/log cross-referencing.
 *
 * Uses 128 bits of CSPRNG entropy (16 random bytes). UUIDv4 is deliberately
 * not used: it carries only 122 random bits, below this project's 128-bit
 * entropy floor for token-like values. The identifier embeds no tenant, user,
 * or request data and is safe to log.
 */
export function newCorrelationId(): string {
  return randomBytes(16).toString("hex");
}
