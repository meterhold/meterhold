import { signAwsRequest, type AwsCredentials } from "./sigv4.js";

export interface SigV4FetchOptions {
  region?: string;
  service?: string;
  credentials: AwsCredentials | (() => Promise<AwsCredentials>);
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/** Default credential chain (env, SSO, instance role). */
export async function defaultAwsCredentials(): Promise<AwsCredentials> {
  const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
  const creds = await defaultProvider()();
  return {
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    ...(creds.sessionToken === undefined ? {} : { sessionToken: creds.sessionToken }),
  };
}

/** Signs each request with SigV4. Use service `execute-api` for an IAM HTTP API or Function URL. */
export function createSigV4Fetch(options: SigV4FetchOptions): typeof fetch {
  const inner = options.fetchImpl ?? fetch;
  const region = options.region ?? process.env.AWS_REGION ?? "us-east-1";
  const service = options.service ?? "execute-api";
  return async (input, init) => {
    const url = requestUrl(input);
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = headerRecord(init?.headers);
    const signed = signAwsRequest({
      method: init?.method ?? "GET",
      url,
      headers,
      body,
      region,
      service,
      credentials: await resolveCredentials(options.credentials),
      now: options.now?.() ?? new Date(),
    });
    return inner(url, { ...init, headers: signed, body: init?.body });
  };
}

async function resolveCredentials(credentials: SigV4FetchOptions["credentials"]): Promise<AwsCredentials> {
  return typeof credentials === "function" ? credentials() : credentials;
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL {
  if (typeof input === "string" || input instanceof URL) return new URL(input);
  return new URL(input.url);
}

function headerRecord(headers: unknown): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) record[String(pair[0])] = String(pair[1]);
    }
    return record;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === "string") record[key] = value;
    }
  }
  return record;
}
