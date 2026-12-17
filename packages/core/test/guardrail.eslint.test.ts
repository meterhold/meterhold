import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function lint(code: string, filePath: string): Promise<string> {
  const eslint = new ESLint({ cwd: root });
  const results = await eslint.lintText(code, { filePath });
  return results.flatMap((result) => result.messages.map((message) => message.message)).join("\n");
}

describe("core import guardrails", () => {
  it("rejects AWS SDK, node:http, and fetch inside core", async () => {
    const messages = await lint(
      `
        import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
        import http from "node:http";
        export const marker = { DynamoDBClient, http };
        export async function pull(): Promise<unknown> {
          return fetch("https://example.invalid");
        }
      `,
      path.join(root, "packages/core/src/forbidden-fixture.ts"),
    );
    expect(messages).toMatch(/@aws-sdk\/\*/);
    expect(messages).toMatch(/node:http/);
    expect(messages).toMatch(/fetch/);
  });

  it("rejects node:crypto so hashing stays portable", async () => {
    const messages = await lint(
      `
        import { createHash } from "node:crypto";
        export const hex = createHash("sha256").update("spendgate").digest("hex");
      `,
      path.join(root, "packages/core/src/hash-fixture.ts"),
    );
    expect(messages).toMatch(/node:crypto/);
  });
});
