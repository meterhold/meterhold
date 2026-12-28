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

function filesMatching(dir: string, predicate: (name: string) => boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...filesMatching(full, predicate));
    else if (predicate(full)) found.push(full);
  }
  return found;
}

describe("sdk packaging", () => {
  it("has an empty runtime dependency map, only type-imports core, and keeps zero node:* imports outside src/node/", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies: Record<string, string>;
      exports: Record<string, unknown>;
    };
    expect(pkg.dependencies).toEqual({});
    expect(pkg.exports["./node"]).toEqual({
      types: "./dist/node/index.d.ts",
      import: "./dist/node/index.js",
    });
    const root = path.dirname(fileURLToPath(import.meta.url));
    const srcRoot = path.join(root, "../src");
    const srcNodeRoot = path.join(srcRoot, "node") + path.sep;
    for (const file of filesMatching(srcRoot, (f) => f.endsWith(".ts"))) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/@aws-sdk\//);
      expect(text).not.toContain("@meterhold/aws");
      expect(text).not.toContain("@meterhold/core");
      expect(text).not.toContain("node:crypto");
      if (!file.startsWith(srcNodeRoot)) {
        expect(text, `unexpected node:* import in Edge-safe module ${file}`).not.toMatch(
          /["']node:[a-z0-9_/-]+["']/,
        );
      }
    }
    expect(receiptsMatch).toBe(true);
    expect(categoriesMatch).toBe(true);
    const sdkRoot = path.resolve(root, "../");
    const tsc = path.resolve(sdkRoot, "../../node_modules/typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: sdkRoot, stdio: "pipe" });
    const distRoot = path.join(sdkRoot, "dist");
    const distNodeRoot = path.join(distRoot, "node") + path.sep;
    const declarations = filesMatching(distRoot, (file) => file.endsWith(".d.ts"));
    expect(declarations.length).toBeGreaterThan(0);
    for (const file of declarations) {
      expect(readFileSync(file, "utf8")).not.toContain("@meterhold/core");
    }
    for (const file of filesMatching(distRoot, (f) => f.endsWith(".js") || f.endsWith(".d.ts"))) {
      if (!file.startsWith(distNodeRoot)) {
        expect(readFileSync(file, "utf8"), `unexpected node:* import in built file ${file}`).not.toMatch(
          /["']node:[a-z0-9_/-]+["']/,
        );
      }
    }
  });
});
