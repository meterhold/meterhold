import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("DynamoDB ConditionExpression safety", () => {
  it("uses headroom comparisons instead of arithmetic conditions", () => {
    const source = readFileSync(new URL("../src/dynamo-budget-repo.ts", import.meta.url), "utf8");
    expect(source).toContain("attribute_not_exists(PK)");
    expect(source).toContain("headroomMicroUsd");
    expect(source).toContain("#ttl");
    expect(source).toContain("softWarnHeadroomMicroUsd");
    expect(source).not.toMatch(/spentMicroUsd,\s*:zero\)\s*\+/);
    expect(source).not.toMatch(/spentMicroUsd\s*\+\s*reservedMicroUsd/);
    expect(source).not.toMatch(/\*\s*:hundred/);
    expect(source).not.toMatch(/hardCapMicroUsd\s*\*\s*softWarnPct/);
    const conditionOnly = [...source.matchAll(/ConditionExpression:\s*(?:([a-zA-Z]+)|`([^`]+)`|"([^"]+)")/g)].map(
      (match) => match[1] ?? match[2] ?? match[3] ?? "",
    );
    for (const expression of conditionOnly) {
      if (!expression.includes(" ") && !expression.includes(":")) continue; // variable reference
      expect(expression).not.toContain("if_not_exists");
      expect(expression).not.toContain(" + ");
      expect(expression).not.toContain(" * ");
    }
  });
});
