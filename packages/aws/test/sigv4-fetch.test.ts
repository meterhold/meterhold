import { describe, expect, it } from "vitest";
import { createSigV4Fetch } from "../src/sigv4-fetch.js";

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
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261217\/us-east-1\/execute-api\/aws4_request, SignedHeaders=.*host.*x-amz-date.*/,
    );
    expect(first?.get("x-amz-date")).toBe("20261217T000000Z");
    expect(first?.get("x-amz-security-token")).toBe("session-token");
    expect(authorization).not.toBe(seen[1]?.headers.get("authorization"));
  });
});
