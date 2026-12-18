import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.terraform/**",
      "**/coverage/**",
      "infra/terraform/build/**",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["packages/core/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "@meterhold/core cannot use fetch",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:http",
              message: "@meterhold/core cannot import node:http",
            },
            {
              name: "node:https",
              message: "@meterhold/core cannot import node:https",
            },
            {
              name: "undici",
              message: "@meterhold/core cannot import undici",
            },
            {
              name: "node:crypto",
              message: "@meterhold/core cannot import node:crypto",
            },
          ],
          patterns: [
            {
              group: ["@aws-sdk/*"],
              message: "@meterhold/core cannot import @aws-sdk/*",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/sdk/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:crypto",
              message: "@meterhold/sdk cannot import node:crypto",
            },
          ],
          patterns: [
            {
              group: ["@aws-sdk/*"],
              message: "@meterhold/sdk cannot import @aws-sdk/*",
            },
          ],
        },
      ],
    },
  },
);
