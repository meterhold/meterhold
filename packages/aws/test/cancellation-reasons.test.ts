import { describe, expect, it } from "vitest";
import { classifyCancellation } from "../src/cancellation-reasons.js";

describe("classifyCancellation", () => {
  it("lets a cap failure win when the run item fails too", () => {
    expect(
      classifyCancellation([
        { Code: "ConditionalCheckFailed" },
        { Code: "None" },
        { Code: "ConditionalCheckFailed" },
      ]),
    ).toBe("cap");
  });

  it("lets a duplicate reservation win over a cap failure", () => {
    expect(
      classifyCancellation([
        { Code: "ConditionalCheckFailed" },
        { Code: "ConditionalCheckFailed" },
        { Code: "None" },
      ]),
    ).toBe("idempotency");
  });

  it("asks for a retry on transaction conflicts and maps validation to internal", () => {
    expect(classifyCancellation([{ Code: "TransactionConflict" }, { Code: "None" }])).toBe("retry");
    expect(classifyCancellation([{ Code: "ThrottlingError" }])).toBe("retry");
    expect(classifyCancellation([{ Code: "ValidationError" }])).toBe("validation");
  });
});
