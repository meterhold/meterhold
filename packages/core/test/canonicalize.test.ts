import { describe, expect, it } from "vitest";
import { CanonicalJsonError, argsSha256, canonicalizeJson } from "../src/domain/canonicalize.js";

describe("canonicalizeJson", () => {
  it("sorts object keys and ignores key order", () => {
    const left = canonicalizeJson({ b: 1, a: { d: true, c: null } });
    const right = canonicalizeJson({ a: { c: null, d: true }, b: 1 });
    expect(left).toEqual({ a: { c: null, d: true }, b: 1 });
    expect(argsSha256({ b: 1, a: { d: true, c: null } })).toBe(argsSha256({ a: { c: null, d: true }, b: 1 }));
    expect(JSON.stringify(left)).toBe(JSON.stringify(right));
  });

  it("omits undefined object properties and preserves array order", () => {
    expect(canonicalizeJson({ z: undefined, a: 1, m: [3, undefined, 1] })).toEqual({ a: 1, m: [3, null, 1] });
  });

  it("throws a typed error on circular references", () => {
    const value: { self?: unknown } = {};
    value.self = value;
    expect(() => canonicalizeJson(value)).toThrow(CanonicalJsonError);
  });
});
