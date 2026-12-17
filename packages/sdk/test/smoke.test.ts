import { describe, expect, it } from "vitest";
import { AI_PACKAGE_EXPORT } from "../src/ai/index.js";
import { PACKAGE_NAME } from "../src/index.js";

describe("@spendgate/sdk", () => {
  it("loads the package entry and the ai subpath", () => {
    expect(PACKAGE_NAME).toBe("@spendgate/sdk");
    expect(AI_PACKAGE_EXPORT).toBe("@spendgate/sdk/ai");
  });
});
