import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packages = path.resolve(here, "../..");
const repoRoot = path.resolve(packages, "..");
const outDir = path.join(repoRoot, "infra/terraform/build");
const outfile = path.join(outDir, "index.mjs");

await mkdir(outDir, { recursive: true });

await build({
  entryPoints: [path.join(here, "index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  sourcemap: true,
  // AWS SDK v3 is CJS and calls require("node:https") while initializing.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  alias: {
    "@spendgate/core": path.join(packages, "core/src/index.ts"),
    "@spendgate/aws": path.join(packages, "aws/src/index.ts"),
  },
});

console.log(`wrote ${outfile}`);
