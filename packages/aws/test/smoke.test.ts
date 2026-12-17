import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("@spendgate/aws", () => {
  it("loads the package entry", () => {
    expect(PACKAGE_NAME).toBe("@spendgate/aws");
  });
});
