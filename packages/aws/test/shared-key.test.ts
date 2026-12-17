import { describe, expect, it } from "vitest";
import { resolveSharedKey } from "../src/shared-key.js";

describe("resolveSharedKey", () => {
  it("uses the process override and otherwise reads the secret without treating the ARN as the key", async () => {
    await expect(resolveSharedKey({ SPENDGATE_SHARED_KEY: " local-key " })).resolves.toBe("local-key");
    await expect(resolveSharedKey({})).resolves.toBeUndefined();
    await expect(
      resolveSharedKey({ SPENDGATE_SHARED_KEY_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:1:secret:k" }, {
        async getSecret(secretId) {
          expect(secretId).toContain("secret:k");
          return "from-secrets-manager";
        },
      }),
    ).resolves.toBe("from-secrets-manager");
    await expect(
      resolveSharedKey({ SPENDGATE_SHARED_KEY_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:1:secret:empty" }, {
        async getSecret() {
          return undefined;
        },
      }),
    ).rejects.toThrow("shared key secret is empty");
  });
});
