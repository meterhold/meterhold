import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSigV4Fetch, signAwsRequest } from "../src/index.js";
import * as awsExports from "../src/index.js";

const credentials = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  sessionToken: "session-token",
};

describe("createSigV4Fetch", () => {
  it("signs the execute-api request and changes the signature when the body changes", async () => {
    const seen: { headers: Headers; body: string }[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen.push({ headers: new Headers(init?.headers), body: String(init?.body ?? "") });
      return new Response("{}", { status: 200 });
    };
    const signed = createSigV4Fetch({
      region: "us-east-1",
      credentials,
      fetchImpl,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
    });
    await signed("https://example.execute-api.us-east-1.amazonaws.com/v1/reserve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"tenantId":"acme"}',
    });
    await signed("https://example.execute-api.us-east-1.amazonaws.com/v1/reserve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"tenantId":"other"}',
    });
    const first = seen[0]?.headers;
    const authorization = first?.get("authorization") ?? "";
    expect(authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261217\/us-east-1\/execute-api\/aws4_request, SignedHeaders=.*host.*x-amz-content-sha256.*x-amz-date.*/,
    );
    expect(first?.get("x-amz-date")).toBe("20261217T000000Z");
    expect(first?.get("x-amz-security-token")).toBe("session-token");
    expect(authorization).not.toBe(seen[1]?.headers.get("authorization"));
  });

  it("auto-infers service: lambda and region: us-west-2 for Function URLs and signs x-amz-content-sha256", async () => {
    const infer = (awsExports as Record<string, unknown>).inferAwsEndpointTarget as
      | ((url: URL) => { service: "lambda" | "execute-api"; region?: string })
      | undefined;
    expect(infer).toBeTypeOf("function");
    expect(infer?.(new URL("https://abc.lambda-url.us-west-2.on.aws/v1/reserve"))).toEqual({
      service: "lambda",
      region: "us-west-2",
    });
    expect(infer?.(new URL("https://xyz.execute-api.eu-central-1.amazonaws.com/v1/reserve"))).toEqual({
      service: "execute-api",
      region: "eu-central-1",
    });
    expect(infer?.(new URL("https://budget.internal.example.com/v1/reserve"))).toEqual({
      service: "execute-api",
    });

    const seen: { headers: Headers; body: string }[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen.push({ headers: new Headers(init?.headers), body: String(init?.body ?? "") });
      return new Response("{}", { status: 200 });
    };
    const body = '{"tenantId":"acme"}';
    const expectedHash = createHash("sha256").update(body, "utf8").digest("hex");
    const signed = createSigV4Fetch({
      credentials,
      fetchImpl,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
    });
    await signed("https://abc.lambda-url.us-west-2.on.aws/v1/reserve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    const headers = seen[0]?.headers;
    const authorization = headers?.get("authorization") ?? "";
    expect(authorization).toContain("Credential=AKIDEXAMPLE/20261217/us-west-2/lambda/aws4_request");
    expect(authorization).toContain("x-amz-content-sha256");
    expect(headers?.get("x-amz-content-sha256")).toBe(expectedHash);
  });

  it("normalizes pre-encoded %2D and %20 path segments without double-encoding", () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    const encodedHyphen = signAwsRequest({
      method: "GET",
      url: new URL("https://abc.lambda-url.us-west-2.on.aws/v1/tenants/acme%2Dcorp/status"),
      headers: {},
      body: "",
      region: "us-west-2",
      service: "lambda",
      credentials,
      now,
    });
    const plainHyphen = signAwsRequest({
      method: "GET",
      url: new URL("https://abc.lambda-url.us-west-2.on.aws/v1/tenants/acme-corp/status"),
      headers: {},
      body: "",
      region: "us-west-2",
      service: "lambda",
      credentials,
      now,
    });
    expect(encodedHyphen.Authorization).toBe(plainHyphen.Authorization);

    const encodedSpace = signAwsRequest({
      method: "GET",
      url: new URL("https://abc.lambda-url.us-west-2.on.aws/v1/tenants/acme%20corp/status"),
      headers: {},
      body: "",
      region: "us-west-2",
      service: "lambda",
      credentials,
      now,
    });
    const doubleEncodedSpace = signAwsRequest({
      method: "GET",
      url: new URL("https://abc.lambda-url.us-west-2.on.aws/v1/tenants/acme%2520corp/status"),
      headers: {},
      body: "",
      region: "us-west-2",
      service: "lambda",
      credentials,
      now,
    });
    expect(encodedSpace.Authorization).not.toBe(doubleEncodedSpace.Authorization);
  });

  it("hashes Uint8Array, ArrayBuffer, DataView slice, and URLSearchParams bodies and rejects ReadableStream with TypeError", async () => {
    const seen: Headers[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers));
      return new Response("{}", { status: 200 });
    };
    const signed = createSigV4Fetch({
      credentials,
      fetchImpl,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
    });
    const endpoint = "https://abc.lambda-url.us-west-2.on.aws/v1/reserve";

    const backing = new Uint8Array([0, 1, 65, 66, 67, 68, 9, 9, 9, 9]);
    const expectedSliceHash = createHash("sha256").update(Buffer.from("ABCD", "utf8")).digest("hex");
    const fullBufferHash = createHash("sha256").update(backing).digest("hex");
    const emptyHash = createHash("sha256").update("", "utf8").digest("hex");

    const uint8Slice = backing.subarray(2, 6);
    const directSigned = signAwsRequest({
      method: "POST",
      url: new URL(endpoint),
      headers: {},
      body: uint8Slice,
      region: "us-west-2",
      service: "lambda",
      credentials,
      now: new Date("2026-12-17T00:00:00.000Z"),
    });
    expect(directSigned["x-amz-content-sha256"]).toBe(expectedSliceHash);

    await signed(endpoint, { method: "POST", body: uint8Slice });
    expect(seen[0]?.get("x-amz-content-sha256")).toBe(expectedSliceHash);
    expect(seen[0]?.get("x-amz-content-sha256")).not.toBe(fullBufferHash);
    expect(seen[0]?.get("x-amz-content-sha256")).not.toBe(emptyHash);

    const exactArrayBuffer = backing.slice(2, 6).buffer;
    await signed(endpoint, { method: "POST", body: exactArrayBuffer });
    expect(seen[1]?.get("x-amz-content-sha256")).toBe(expectedSliceHash);

    const dataViewSlice = new DataView(backing.buffer, 2, 4);
    await signed(endpoint, { method: "POST", body: dataViewSlice });
    expect(seen[2]?.get("x-amz-content-sha256")).toBe(expectedSliceHash);

    const params = new URLSearchParams({ tenantId: "acme", period: "2026-12" });
    const expectedParamsHash = createHash("sha256").update(params.toString(), "utf8").digest("hex");
    await signed(endpoint, { method: "POST", body: params });
    expect(seen[3]?.get("x-amz-content-sha256")).toBe(expectedParamsHash);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(uint8Slice);
        controller.close();
      },
    });
    await expect(signed(endpoint, { method: "POST", body: stream })).rejects.toThrow(TypeError);
  });

  it("merges Request headers case-insensitively, signs and forwards Request bodies, snapshots mutable buffers, and still rejects direct ReadableStream init bodies", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response("{}", { status: 200 });
    };
    const now = new Date("2026-12-17T00:00:00.000Z");
    const endpoint = "https://abc.lambda-url.us-west-2.on.aws/v1/reserve";
    const signed = createSigV4Fetch({
      credentials,
      fetchImpl,
      now: () => now,
    });

    // 1. Bodyless Request with Request headers + case-insensitive init.headers override
    const getReq = new Request(endpoint, {
      headers: {
        "x-custom": "from-req",
        "x-override": "old",
      },
    });
    await signed(getReq, {
      headers: {
        "X-Override": "new",
      },
    });

    const firstCall = calls[0];
    expect(firstCall?.url).toBe(endpoint);
    expect(firstCall?.init?.method).toBe("GET");
    expect(firstCall?.init?.body).toBeUndefined();
    expect("body" in (firstCall?.init ?? {})).toBe(false);

    const firstRawHeaders = (firstCall?.init?.headers ?? {}) as Record<string, string>;
    const overrideKeys = Object.keys(firstRawHeaders).filter((k) => k.toLowerCase() === "x-override");
    expect(overrideKeys).toEqual(["x-override"]);
    expect(firstRawHeaders["x-override"]).toBe("new");
    expect(firstRawHeaders["x-custom"]).toBe("from-req");

    const expectedGetSigned = signAwsRequest({
      method: "GET",
      url: new URL(endpoint),
      headers: {
        "x-custom": "from-req",
        "x-override": "new",
      },
      body: "",
      region: "us-west-2",
      service: "lambda",
      credentials,
      now,
    });
    expect(firstRawHeaders).toEqual(expectedGetSigned);

    // 2. POST Request with JSON body, content-type, and W3C baggage (no init passed)
    const jsonPayload = '{"tenantId":"acme"}';
    const postReq = new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        baggage: "meterhold-tenant=acme",
      },
      body: jsonPayload,
    });
    await signed(postReq);

    expect(postReq.bodyUsed).toBe(false);
    const secondCall = calls[1];
    expect(secondCall?.init?.method).toBe("POST");
    expect(secondCall?.init?.body).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(secondCall?.init?.body as Uint8Array).toString("utf8")).toBe(jsonPayload);

    const secondRawHeaders = (secondCall?.init?.headers ?? {}) as Record<string, string>;
    const expectedPostHash = createHash("sha256").update(jsonPayload, "utf8").digest("hex");
    expect(secondRawHeaders["x-amz-content-sha256"]).toBe(expectedPostHash);
    expect(secondRawHeaders.Authorization).toContain("baggage");
    expect(secondRawHeaders.Authorization).toContain("content-type");

    const expectedPostSigned = signAwsRequest({
      method: "POST",
      url: new URL(endpoint),
      headers: {
        "content-type": "application/json",
        baggage: "meterhold-tenant=acme",
      },
      body: new TextEncoder().encode(jsonPayload),
      region: "us-west-2",
      service: "lambda",
      credentials,
      now,
    });
    expect(secondRawHeaders).toEqual(expectedPostSigned);

    // 3. Mutable Uint8Array in init.body is copied before async credential resolution
    const mutable = new TextEncoder().encode(jsonPayload);
    const mutatingSigned = createSigV4Fetch({
      credentials: async () => {
        mutable[0] = 0x58; // mutate caller buffer mid-flight
        return credentials;
      },
      fetchImpl,
      now: () => now,
    });
    await mutatingSigned(endpoint, { method: "POST", body: mutable });
    const thirdCall = calls[2];
    const thirdRawHeaders = (thirdCall?.init?.headers ?? {}) as Record<string, string>;
    expect(thirdRawHeaders["x-amz-content-sha256"]).toBe(expectedPostHash);
    expect(Buffer.from(thirdCall?.init?.body as Uint8Array).toString("utf8")).toBe(jsonPayload);

    // 4. Direct ReadableStream in init.body still rejects with TypeError
    await expect(signed(endpoint, { method: "POST", body: new ReadableStream() })).rejects.toThrow(TypeError);
  });
});
