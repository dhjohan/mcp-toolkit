import { describe, expect, it } from "vitest";

import {
  canonicalArgsHash,
  CanonicalizationError,
  canonicalize,
} from "../src/canonical/jcs.js";

describe("canonicalize", () => {
  it("matches the RFC 8785 sample", () => {
    // Section 3.2.2: parsed input with numbers subject to rounding, escaped
    // string data, and literals.
    const sample = {
      // Parsed from the RFC's decimal text: the double is the rounded value,
      // which is exactly the behavior under test.
      numbers: [Number("333333333.33333329"), 1e30, 4.5, 2e-3, 1e-27],
      string: "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"/",
      literals: [null, true, false],
    };

    // Section 3.2.3 expected output; the string fragment is the ECMAScript
    // escaping this scheme is defined in terms of, checked exactly below.
    expect(canonicalize(sample)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":' +
        JSON.stringify(sample.string) +
        "}",
    );
  });

  it("sorts properties by UTF-16 code units", () => {
    // Section 3.2.3 sorting example.
    const input = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };

    expect(canonicalize(input)).toBe(
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign","😀":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}',
    );
  });

  it.each([
    // Appendix B: ECMAScript-compatible number serialization samples.
    [0, "0"],
    [-0, "0"],
    [5e-324, "5e-324"],
    [-5e-324, "-5e-324"],
    [1.7976931348623157e308, "1.7976931348623157e+308"],
    [-1.7976931348623157e308, "-1.7976931348623157e+308"],
    [9007199254740992, "9007199254740992"],
    [-9007199254740992, "-9007199254740992"],
    [295147905179352830000, "295147905179352830000"],
    [9.999999999999997e22, "9.999999999999997e+22"],
    [1e23, "1e+23"],
    [1.0000000000000001e23, "1.0000000000000001e+23"],
    [999999999999999700000, "999999999999999700000"],
    [999999999999999900000, "999999999999999900000"],
    [1e21, "1e+21"],
    [9.999999999999997e-7, "9.999999999999997e-7"],
    [0.000001, "0.000001"],
    [333333333.3333332, "333333333.3333332"],
    [333333333.33333325, "333333333.33333325"],
    [333333333.3333333, "333333333.3333333"],
    [333333333.3333334, "333333333.3333334"],
    [333333333.33333343, "333333333.33333343"],
    [-0.0000033333333333333333, "-0.0000033333333333333333"],
    // Exactly 1424953923781206.25, rounded to the nearest even double.
    [Number("1424953923781206.2"), "1424953923781206.2"],
  ])("serializes the number %s as %s", (value, expected) => {
    expect(canonicalize(value)).toBe(expected);
  });

  it("escapes strings per ECMAScript", () => {
    expect(canonicalize("\u000f")).toBe('"\\u000f"');
    expect(canonicalize("\n")).toBe('"\\n"');
    expect(canonicalize('"')).toBe('"\\""');
    expect(canonicalize("\\")).toBe('"\\\\"');
    // Outside the control range, characters are emitted as-is.
    expect(canonicalize("€")).toBe('"€"');
  });

  it("keeps array order and sorts nested objects", () => {
    expect(canonicalize([{ b: 1, a: 2 }, { d: [3, { z: 1, y: 2 }] }])).toBe(
      '[{"a":2,"b":1},{"d":[3,{"y":2,"z":1}]}]',
    );
  });

  it("rejects a sparse array instead of silently dropping holes", () => {
    // Holes are not indexable values, so a sparse array has no canonical form.
    const sparse = new Array<number>(3);
    sparse[0] = 1;
    sparse[2] = 3;
    expect(() => canonicalize(sparse)).toThrow(CanonicalizationError);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["undefined", undefined],
    ["a function", () => undefined],
    ["a symbol", Symbol("s")],
    ["a bigint", 1n],
  ])("rejects %s", (_label, value) => {
    expect(() => canonicalize(value)).toThrow(CanonicalizationError);
  });

  it("rejects a lone surrogate in a string or a property name", () => {
    expect(() => canonicalize("a\uD800b")).toThrow(CanonicalizationError);
    expect(() => canonicalize({ "\uDC00": 1 })).toThrow(CanonicalizationError);
  });

  it("rejects non-plain objects", () => {
    expect(() => canonicalize(new Date())).toThrow(CanonicalizationError);
    expect(() => canonicalize(Buffer.from("x"))).toThrow(CanonicalizationError);
  });

  it("rejects cycles but allows repeated references", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalize(cyclic)).toThrow(CanonicalizationError);

    const shared = { a: 1 };
    expect(canonicalize({ x: shared, y: shared })).toBe(
      '{"x":{"a":1},"y":{"a":1}}',
    );
  });
});

describe("canonicalArgsHash", () => {
  const base = {
    tenantId: "tenant-a",
    toolName: "list_projects",
    args: { limit: 20, cursor: "abc" },
  };

  it("is a lowercase hex SHA-256", () => {
    expect(canonicalArgsHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is independent of argument key order", () => {
    expect(
      canonicalArgsHash({ ...base, args: { cursor: "abc", limit: 20 } }),
    ).toBe(canonicalArgsHash(base));
  });

  it("binds tenant, tool, and arguments", () => {
    const hash = canonicalArgsHash(base);

    expect(canonicalArgsHash({ ...base, tenantId: "tenant-b" })).not.toBe(hash);
    expect(
      canonicalArgsHash({ ...base, toolName: "get_server_status" }),
    ).not.toBe(hash);
    expect(
      canonicalArgsHash({ ...base, args: { limit: 21, cursor: "abc" } }),
    ).not.toBe(hash);
  });

  it("rejects arguments with no canonical form", () => {
    expect(() =>
      canonicalArgsHash({ ...base, args: { limit: Number.NaN } }),
    ).toThrow(CanonicalizationError);
  });
});
