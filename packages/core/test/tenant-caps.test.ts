import { describe, expect, it } from "vitest";
import { tenantCapsFromJson } from "../src/domain/tenant-caps.js";

describe("tenantCapsFromJson", () => {
  it("parses a tenant map and rejects empty input", () => {
    expect(tenantCapsFromJson(undefined)).toBeUndefined();
    expect(tenantCapsFromJson("")).toBeUndefined();
    expect(tenantCapsFromJson('{"acme":{"hardCapMicroUsd":1000,"fallbackModel":"cheap"}}')).toEqual({
      acme: { hardCapMicroUsd: 1000, fallbackModel: "cheap" },
    });
  });
});
