import { signAwsRequest, type AwsCredentials } from "./sigv4.js";

export interface SigV4FetchOptions {
  region?: string;
  service?: string;
  credentials: AwsCredentials | (() => Promise<AwsCredentials>);
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

type CredentialProvider = () => Promise<AwsCredentials>;

let sharedNodeProvider: CredentialProvider | undefined;

/** One default credential chain for the process. Later calls refresh through that same provider. */
function sharedDefaultCredentials(): CredentialProvider {
  if (!sharedNodeProvider) {
    const pending = import("@aws-sdk/credential-provider-node").then(({ defaultProvider }) => defaultProvider());
    sharedNodeProvider = async () => {
      const provider = await pending;
      const creds = await provider();
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        ...(creds.sessionToken === undefined ? {} : { sessionToken: creds.sessionToken }),
      };
    };
  }
  return sharedNodeProvider;
}

/** Default credential chain (env, SSO, instance role). */
export async function defaultAwsCredentials(): Promise<AwsCredentials> {
  return sharedDefaultCredentials()();
}

function bindCredentials(source: SigV4FetchOptions["credentials"]): CredentialProvider {
  if (typeof source !== "function") return async () => source;
  if (source === defaultAwsCredentials) return sharedDefaultCredentials();
  return source;
}

function createSigner(region: string, service: string) {
  return {
    sign(input: {
      method: string;
      url: URL;
      headers: Record<string, string>;
      body: string;
      credentials: AwsCredentials;
      now: Date;
    }): Record<string, string> {
      return signAwsRequest({ ...input, region, service });
    },
  };
}

/**
 * Signs each request with SigV4. Use service `execute-api` for an IAM HTTP API and `lambda` for a Function URL.
 * The default fetch is Node's global fetch, which keeps the origin's connection alive across calls.
 */
export function createSigV4Fetch(options: SigV4FetchOptions): typeof fetch {
  const inner = options.fetchImpl ?? fetch;
  const region = options.region ?? process.env.AWS_REGION ?? "us-east-1";
  const service = options.service ?? "execute-api";
  const signer = createSigner(region, service);
  const credentials = bindCredentials(options.credentials);
  return async (input, init) => {
    const url = requestUrl(input);
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = headerRecord(init?.headers);
    const signed = signer.sign({
      method: init?.method ?? "GET",
      url,
      headers,
      body,
      credentials: await credentials(),
      now: options.now?.() ?? new Date(),
    });
    return inner(url, { ...init, headers: signed, body: init?.body });
  };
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
