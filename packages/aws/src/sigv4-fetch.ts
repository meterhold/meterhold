import { signAwsRequest, type AwsCredentials } from "./sigv4.js";

export interface SigV4FetchOptions {
  region?: string;
  service?: string;
  credentials: AwsCredentials | (() => Promise<AwsCredentials>);
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

type CredentialProvider = () => Promise<AwsCredentials>;

const LAMBDA_URL_HOST_PATTERN = /\.lambda-url\.([a-z0-9-]+)\.on\.aws$/;
const EXECUTE_API_HOST_PATTERN = /\.execute-api\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/;

export function inferAwsEndpointTarget(url: URL): { service: "lambda" | "execute-api"; region?: string } {
  const host = url.hostname.toLowerCase();
  const lambdaMatch = LAMBDA_URL_HOST_PATTERN.exec(host);
  if (lambdaMatch?.[1]) {
    return { service: "lambda", region: lambdaMatch[1] };
  }
  const apiMatch = EXECUTE_API_HOST_PATTERN.exec(host);
  if (apiMatch?.[1]) {
    return { service: "execute-api", region: apiMatch[1] };
  }
  return { service: "execute-api" };
}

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

/**
 * Signs each request with SigV4. Auto-infers service (`lambda` vs `execute-api`) and region from AWS hostnames
 * whenever `options.service` or `options.region` is omitted, and signs `x-amz-content-sha256` on every payload.
 * The default fetch is Node's global fetch, which keeps the origin's connection alive across calls.
 */
export function createSigV4Fetch(options: SigV4FetchOptions): typeof fetch {
  const inner = options.fetchImpl ?? fetch;
  const credentials = bindCredentials(options.credentials);
  return async (input, init) => {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const url = requestUrl(input);
    const inferred = inferAwsEndpointTarget(url);
    const region = options.region ?? inferred.region ?? process.env.AWS_REGION ?? "us-east-1";
    const service = options.service ?? inferred.service;
    const { bodyToSign, forwardedBody } = await resolveRequestBody(input, init);
    const headers = {
      ...(isRequest ? headerRecord(input.headers) : {}),
      ...headerRecord(init?.headers),
    };
    const method = init?.method ?? (isRequest ? input.method : undefined) ?? "GET";
    const signed = signAwsRequest({
      method,
      url,
      headers,
      body: bodyToSign,
      region,
      service,
      credentials: await credentials(),
      now: options.now?.() ?? new Date(),
    });
    const nextInit: RequestInit = {
      ...init,
      method,
      headers: signed,
    };
    if (forwardedBody !== undefined) {
      nextInit.body = forwardedBody;
    } else {
      delete nextInit.body;
    }
    return inner(url, nextInit);
  };
}

type FetchBody = NonNullable<RequestInit["body"]>;

async function resolveRequestBody(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Promise<{ bodyToSign: string | Uint8Array; forwardedBody: RequestInit["body"] }> {
  if (init?.body !== undefined) {
    if (init.body === null) {
      return { bodyToSign: "", forwardedBody: null };
    }
    return normalizeRequestBody(init.body);
  }
  if (typeof Request !== "undefined" && input instanceof Request && input.body !== null) {
    const reqBytes = new Uint8Array(await input.clone().arrayBuffer());
    return { bodyToSign: reqBytes, forwardedBody: reqBytes };
  }
  return { bodyToSign: "", forwardedBody: undefined };
}

function normalizeRequestBody(raw: FetchBody): { bodyToSign: string | Uint8Array; forwardedBody: FetchBody } {
  if (typeof raw === "string") {
    return { bodyToSign: raw, forwardedBody: raw };
  }
  if (raw instanceof Uint8Array) {
    const copy = copyBytes(raw);
    return { bodyToSign: copy, forwardedBody: copy };
  }
  if (raw instanceof ArrayBuffer) {
    const copy = copyBytes(new Uint8Array(raw));
    return { bodyToSign: copy, forwardedBody: copy };
  }
  if (ArrayBuffer.isView(raw)) {
    const copy = copyBytes(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    return { bodyToSign: copy, forwardedBody: copy };
  }
  if (typeof URLSearchParams !== "undefined" && raw instanceof URLSearchParams) {
    const encoded = raw.toString();
    return { bodyToSign: encoded, forwardedBody: new URLSearchParams(encoded) };
  }
  throw new TypeError(
    "createSigV4Fetch supports string, Uint8Array, ArrayBuffer, ArrayBufferView, or URLSearchParams bodies",
  );
}

function copyBytes(view: Uint8Array) {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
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
      record[key.toLowerCase()] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) {
        record[String(pair[0]).toLowerCase()] = String(pair[1]);
      }
    }
    return record;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === "string") record[key.toLowerCase()] = value;
    }
  }
  return record;
}
