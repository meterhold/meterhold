import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("@spendgate/lambda-api", () => {
  it("loads the package entry", () => {
    expect(PACKAGE_NAME).toBe("@spendgate/lambda-api");
  });
});
