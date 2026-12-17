import { z } from "zod";
import { IdentifierSchema } from "./schemas.js";
import type { TenantCapSeed } from "./state-machine.js";

const TenantCapSeedSchema = z.object({
  hardCapMicroUsd: z.number().int().nonnegative(),
  fallbackModel: IdentifierSchema.optional(),
});

export const TenantCapsSchema = z.record(IdentifierSchema, TenantCapSeedSchema);

export function tenantCapsFromJson(raw: string | undefined): Record<string, TenantCapSeed> | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return TenantCapsSchema.parse(JSON.parse(raw));
}
