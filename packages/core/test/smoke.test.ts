import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("@spendgate/core", () => {
  it("loads the package entry", () => {
    expect(PACKAGE_NAME).toBe("@spendgate/core");
  });
});
