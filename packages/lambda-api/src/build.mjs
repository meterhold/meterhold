import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const packages = path.resolve(here, "../..");

await build({
  entryPoints: [path.join(here, "index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: path.join(here, "../dist/index.mjs"),
  sourcemap: true,
  alias: {
    "@spendgate/core": path.join(packages, "core/src/index.ts"),
    "@spendgate/aws": path.join(packages, "aws/src/index.ts"),
  },
});
