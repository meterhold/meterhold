import { describe, expect, it } from "vitest";
import { estimateTokensFromText } from "../src/tokens.js";

describe("estimateTokensFromText", () => {
  it("ceils utf-8 bytes divided by 3.5", () => {
    expect(estimateTokensFromText("")).toBe(0);
    expect(estimateTokensFromText("hello")).toBe(Math.ceil(5 / 3.5));
    expect(estimateTokensFromText("é")).toBe(Math.ceil(2 / 3.5));
    expect(estimateTokensFromText("😀")).toBe(Math.ceil(4 / 3.5));
  });
});
