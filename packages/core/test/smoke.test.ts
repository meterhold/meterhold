import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "../src/index.js";

describe("@meterhold/core", () => {
  it("loads the package entry", () => {
    expect(PACKAGE_NAME).toBe("@meterhold/core");
  });
});
