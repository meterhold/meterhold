import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

export interface SecretReader {
  getSecret(secretId: string): Promise<string | undefined>;
}

/** Prefer a process env override. Otherwise read the Secrets Manager ARN. The ARN is not the key. */
export async function resolveSharedKey(
  env: Record<string, string | undefined>,
  reader?: SecretReader,
): Promise<string | undefined> {
  const direct = env.SPENDGATE_SHARED_KEY?.trim();
  if (direct) return direct;
  const arn = env.SPENDGATE_SHARED_KEY_SECRET_ARN?.trim();
  if (!arn) return undefined;
  const value = await (reader ?? secretsManagerReader(env.AWS_REGION)).getSecret(arn);
  if (!value) throw new Error("shared key secret is empty");
  return value;
}

function secretsManagerReader(region: string | undefined): SecretReader {
  const client = new SecretsManagerClient(region ? { region } : {});
  return {
    async getSecret(secretId) {
      const result = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      return result.SecretString;
    },
  };
}
