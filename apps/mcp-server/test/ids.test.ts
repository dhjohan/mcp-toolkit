import { describe, expect, it } from "vitest";

import { newUuidV7 } from "../src/db/ids.js";

const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("newUuidV7", () => {
  it("has the RFC 9562 version and variant fields", () => {
    expect(newUuidV7()).toMatch(UUID_V7);
  });

  it("encodes the timestamp in the first 48 bits", () => {
    const timestampMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const id = newUuidV7(timestampMs);

    const timestampHex = id.replaceAll("-", "").slice(0, 12);
    expect(Number.parseInt(timestampHex, 16)).toBe(timestampMs);
  });

  it("sorts lexicographically by time across milliseconds", () => {
    const early = newUuidV7(1_000_000_000_000);
    const late = newUuidV7(1_000_000_000_001);

    expect(early < late).toBe(true);
  });

  it("does not collide", () => {
    const ids = new Set(Array.from({ length: 1_000 }, () => newUuidV7()));

    expect(ids.size).toBe(1_000);
  });
});
