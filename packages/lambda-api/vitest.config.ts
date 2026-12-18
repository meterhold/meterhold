import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "@meterhold/core": path.resolve(here, "../core/src/index.ts"),
      "@meterhold/aws": path.resolve(here, "../aws/src/index.ts"),
    },
  },
});
