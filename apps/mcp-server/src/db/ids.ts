import { randomBytes } from "node:crypto";

/**
 * Generates a UUIDv7 (RFC 9562): a 48-bit Unix millisecond timestamp followed
 * by random bits, with the version (7) and variant (10) fields set.
 *
 * Time-ordered identifiers keep B-tree inserts near the right edge of the
 * index instead of scattering them like random v4 values. Purely lexical
 * ordering is guaranteed across different milliseconds; values created in the
 * same millisecond sort arbitrarily (the random tail decides).
 */
export function newUuidV7(timestampMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 48-bit big-endian timestamp: high 16 bits, then the low 32 bits.
  view.setUint16(0, Math.floor(timestampMs / 0x1_0000_0000), false);
  view.setUint32(2, timestampMs >>> 0, false);

  // Version 7 in the high nibble of octet 6, variant 10 in octet 8.
  view.setUint8(6, (view.getUint8(6) & 0x0f) | 0x70);
  view.setUint8(8, (view.getUint8(8) & 0x3f) | 0x80);

  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
