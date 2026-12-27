import { describe, expect, it } from "vitest";
import { classifyCancellation, type ReserveSlotLayout } from "../src/index.js";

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

  it('classifies DEDUPE slot failure as "dedupe" instead of "run" when layout is provided', () => {
    const dedupeOnlyLayout: ReserveSlotLayout = { dedupeIndex: 2 };
    expect(
      classifyCancellation(
        [{ Code: "None" }, { Code: "None" }, { Code: "ConditionalCheckFailed" }],
        dedupeOnlyLayout,
      ),
    ).toBe("dedupe");

    const runAndDedupeLayout: ReserveSlotLayout = { runIndex: 2, dedupeIndex: 3 };
    expect(
      classifyCancellation(
        [
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ],
        runAndDedupeLayout,
      ),
    ).toBe("dedupe");

    expect(
      classifyCancellation(
        [
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
        runAndDedupeLayout,
      ),
    ).toBe("run");

    expect(
      classifyCancellation([{ Code: "None" }, { Code: "None" }, { Code: "ConditionalCheckFailed" }]),
    ).toBe("run");
  });
});
