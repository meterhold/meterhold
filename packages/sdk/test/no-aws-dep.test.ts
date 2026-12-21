import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CostCategory as CoreCostCategory, SettlementReceipt as CoreReceipt } from "@meterhold/core";
import type { CostCategory as SdkCostCategory, SettlementReceipt as SdkReceipt } from "../src/index.js";

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const receiptsMatch: Equal<SdkReceipt, CoreReceipt> = true;
const categoriesMatch: Equal<SdkCostCategory, CoreCostCategory> = true;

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
      expect(text).not.toContain("@meterhold/aws");
      expect(text).not.toContain("@meterhold/core");
      expect(text).not.toContain("node:crypto");
    }
    expect(receiptsMatch).toBe(true);
    expect(categoriesMatch).toBe(true);
    const sdkRoot = path.resolve(root, "../");
    const tsc = path.resolve(sdkRoot, "../../node_modules/typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: sdkRoot, stdio: "pipe" });
    const declarations = sourceFiles(path.join(sdkRoot, "dist")).filter((file) => file.endsWith(".d.ts"));
    expect(declarations.length).toBeGreaterThan(0);
    for (const file of declarations) {
      expect(readFileSync(file, "utf8")).not.toContain("@meterhold/core");
    }
  });
});
