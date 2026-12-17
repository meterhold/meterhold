import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (full.endsWith(".ts")) found.push(full);
  }
  return found;
}

describe("sdk packaging", () => {
  it("has an empty runtime dependency map and only type-imports core", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies).toEqual({});
    const root = path.dirname(fileURLToPath(import.meta.url));
    for (const file of sourceFiles(path.join(root, "../src"))) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/@aws-sdk\//);
      expect(text).not.toMatch(/^import\s+(?!type\b).*@spendgate\/core/m);
    }
  });
});
