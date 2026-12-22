import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createSigV4Fetch, inferAwsEndpointTarget, signAwsRequest, type AwsCredentials } from "../src/index.js";

interface SigV4Vector {
  name: string;
  description?: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  now: string;
  region: string;
  service: "lambda" | "execute-api";
  credentials: AwsCredentials;
  expectedService: "lambda" | "execute-api";
  expectedRegion: string | null;
  expectedHeaders: Record<string, string>;
}

interface SigV4VectorFile {
  version: number;
  vectors: SigV4Vector[];
}

function loadVectors(): SigV4VectorFile {
  const fileUrl = new URL("../../../spec/sigv4-vectors.json", import.meta.url);
  return JSON.parse(readFileSync(fileUrl, "utf8")) as SigV4VectorFile;
}

describe("shared cross-language SigV4 conformance vectors (spec/sigv4-vectors.json)", () => {
  it("contains at least 5 deterministic vectors covering Lambda URL, API Gateway RFC 3986 query/path, custom domain, UTF-8 body, and header whitespace collapsing", () => {
    const doc = loadVectors();
    expect(doc.version).toBe(1);
    expect(doc.vectors.length).toBeGreaterThanOrEqual(5);

    expect(
      doc.vectors.some(
        (v) =>
          v.url === "https://abc123xyz.lambda-url.us-west-2.on.aws/v1/reserve" &&
          v.method === "POST" &&
          Boolean(v.credentials.sessionToken) &&
          v.expectedService === "lambda" &&
          v.expectedRegion === "us-west-2",
      ),
    ).toBe(true);

    expect(
      doc.vectors.some(
        (v) =>
          v.url ===
            "https://api99.execute-api.eu-west-1.amazonaws.com/v1/tenants/acme%2Dcorp/status?period=2026-12&filter=a%20b!()*'" &&
          v.method === "GET" &&
          v.body === "" &&
          v.credentials.sessionToken === undefined &&
          v.expectedService === "execute-api" &&
          v.expectedRegion === "eu-west-1",
      ),
    ).toBe(true);

    expect(
      doc.vectors.some(
        (v) =>
          v.url === "https://meterhold.internal.example.com/v1/settle" &&
          v.method === "POST" &&
          v.region === "us-east-1" &&
          v.expectedService === "execute-api" &&
          v.expectedRegion === null,
      ),
    ).toBe(true);

    expect(
      doc.vectors.some(
        (v) =>
          v.body === '{"tenantId":"acme","note":"café — €100"}' &&
          v.expectedHeaders["x-amz-content-sha256"] ===
            createHash("sha256").update('{"tenantId":"acme","note":"café — €100"}', "utf8").digest("hex"),
      ),
    ).toBe(true);

    expect(
      doc.vectors.some(
        (v) =>
          v.headers["X-Custom-Note"] === "  alpha   beta\t\tgamma  " &&
          v.expectedHeaders["x-custom-note"] === "alpha beta gamma",
      ),
    ).toBe(true);
  });

  it("matches inferAwsEndpointTarget, signAwsRequest, and createSigV4Fetch byte-for-byte across all vectors", async () => {
    const { vectors } = loadVectors();

    for (const vector of vectors) {
      const url = new URL(vector.url);
      const inferred = inferAwsEndpointTarget(url);
      expect(inferred.service, `${vector.name}: inferred service`).toBe(vector.expectedService);
      if (vector.expectedRegion === null) {
        expect(inferred.region, `${vector.name}: inferred region omitted`).toBeUndefined();
        expect("region" in inferred, `${vector.name}: region key absent`).toBe(false);
      } else {
        expect(inferred.region, `${vector.name}: inferred region`).toBe(vector.expectedRegion);
      }

      const signed = signAwsRequest({
        method: vector.method,
        url,
        headers: vector.headers,
        body: vector.body,
        region: vector.region,
        service: vector.service,
        credentials: vector.credentials,
        now: new Date(vector.now),
      });

      const expectedBodySha = createHash("sha256").update(vector.body, "utf8").digest("hex");
      expect(signed["x-amz-content-sha256"], `${vector.name}: x-amz-content-sha256`).toBe(expectedBodySha);
      expect(signed, `${vector.name}: exact expectedHeaders`).toEqual(vector.expectedHeaders);

      if (vector.credentials.sessionToken) {
        expect(signed["x-amz-security-token"]).toBe(vector.credentials.sessionToken);
      } else {
        expect("x-amz-security-token" in signed).toBe(false);
      }

      let capturedHeaders: Record<string, string> | undefined;
      const sigv4Fetch = createSigV4Fetch({
        ...(vector.expectedRegion === null ? { region: vector.region } : {}),
        credentials: vector.credentials,
        now: () => new Date(vector.now),
        fetchImpl: async (_input, init) => {
          capturedHeaders = init?.headers as Record<string, string>;
          return new Response("{}", { status: 200 });
        },
      });

      await sigv4Fetch(vector.url, {
        method: vector.method,
        headers: vector.headers,
        ...(vector.body.length > 0 ? { body: vector.body } : {}),
      });
      expect(capturedHeaders, `${vector.name}: createSigV4Fetch headers`).toEqual(vector.expectedHeaders);
    }
  });
});
