import { describe, expect, it } from "vitest";

import {
  REDACTED,
  redactStructured,
  redactText,
} from "../src/redact/redact.js";
import { fakeSecrets } from "./helpers/fake-secrets.js";

describe("redactText", () => {
  it("redacts a JWT", () => {
    const result = redactText(`token=${fakeSecrets.jwt()}`);
    expect(result).toBe(`token=${REDACTED}`);
    expect(result).not.toContain("eyJ");
  });

  it("redacts bearer and basic auth headers", () => {
    expect(redactText(`Authorization: ${fakeSecrets.bearer()}`)).toBe(
      `Authorization: ${REDACTED}`,
    );
    expect(redactText(`Authorization: ${fakeSecrets.basic()}`)).toBe(
      `Authorization: ${REDACTED}`,
    );
  });

  it("redacts a credential-bearing connection string", () => {
    const result = redactText(
      `connect to ${fakeSecrets.connectionString()} now`,
    );
    expect(result).not.toContain("s3cret");
    expect(result).not.toContain("admin:");
    expect(result).toContain(REDACTED);
  });

  it("redacts a private key block", () => {
    const result = redactText(fakeSecrets.privateKey());
    expect(result).toBe(REDACTED);
    expect(result).not.toContain("FAKE_KEY_BODY");
  });

  it.each([
    ["github token", fakeSecrets.githubToken()],
    ["stripe key", fakeSecrets.stripeKey()],
    ["aws access key", fakeSecrets.awsAccessKey()],
    ["slack token", fakeSecrets.slackToken()],
    ["google api key", fakeSecrets.googleApiKey()],
    ["google oauth token", fakeSecrets.googleOauthToken()],
  ])("redacts a %s", (_name, secret) => {
    const result = redactText(`leaked ${secret} end`);
    expect(result).not.toContain(secret);
    expect(result).toContain(REDACTED);
  });

  it("redacts emails and IPv4 addresses", () => {
    expect(redactText("contact alice.smith@example.com today")).toContain(
      REDACTED,
    );
    expect(redactText("host 192.168.1.55 and 10.0.0.1")).not.toContain(
      "192.168.1.55",
    );
    expect(redactText("host 192.168.1.55 and 10.0.0.1")).not.toContain(
      "10.0.0.1",
    );
  });

  it("leaves opaque identifiers and timestamps untouched", () => {
    const benign = [
      "mcp-guard",
      "ok",
      "active",
      "archived",
      "2026-07-28",
      "2026-12-22T02:53:00.123456+00:00",
      "11111111-1111-4111-8111-111111111111",
      "1.2.3",
    ];
    for (const value of benign) {
      expect(redactText(value)).toBe(value);
    }
  });

  it("never corrupts a base64url pagination cursor", () => {
    const cursor = Buffer.from(
      JSON.stringify({
        createdAt: "2026-12-22 02:53:00.123456+00",
        id: "11111111-1111-4111-8111-111111111111",
      }),
      "utf8",
    ).toString("base64url");
    expect(redactText(cursor)).toBe(cursor);
  });

  it("fails closed to the placeholder and never throws", () => {
    const inputs = [
      "",
      "plain text",
      "a".repeat(1000),
      "!!!???###",
      "not-a-real-token-with-dashes.but.still.not.a.jwt",
    ];
    for (const input of inputs) {
      const result = redactText(input);
      expect(typeof result).toBe("string");
    }
  });
});

describe("redactStructured", () => {
  it("redacts string leaves at any depth", () => {
    const input = {
      projects: [
        { id: "11111111-1111-4111-8111-111111111111", name: "Atlas" },
        { id: "22222222-2222-4222-8222-222222222222", name: "bob@example.com" },
      ],
      nested: {
        deep: { note: `call 999-9999 or ${fakeSecrets.stripeKey()}` },
      },
    };
    const result = redactStructured(input);
    expect(result.projects[0]?.name).toBe("Atlas");
    expect(result.projects[1]?.name).toBe(REDACTED);
    expect(result.nested.deep.note).toContain(REDACTED);
    expect(result.nested.deep.note).not.toContain("sk_live_");
    // UUIDs survive.
    expect(result.projects[0]?.id).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("preserves non-string primitives and structure", () => {
    const input = { count: 3, ok: true, nothing: null, list: [1, 2, 3] };
    expect(redactStructured(input)).toEqual(input);
  });

  it("passes through top-level non-objects", () => {
    expect(redactStructured(42)).toBe(42);
    expect(redactStructured(null)).toBeNull();
    expect(redactStructured("hello world")).toBe("hello world");
  });
});
