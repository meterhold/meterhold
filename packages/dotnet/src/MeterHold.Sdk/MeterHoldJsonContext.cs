using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace MeterHold.Sdk;

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(ReserveRequest))]
[JsonSerializable(typeof(ReserveResponse))]
[JsonSerializable(typeof(SettleRequest))]
[JsonSerializable(typeof(SettlementReceipt))]
[JsonSerializable(typeof(SettleResponseEnvelope))]
[JsonSerializable(typeof(TenantStatus))]
[JsonSerializable(typeof(TrancheSummaryV1))]
[JsonSerializable(typeof(TrancheModelStats))]
[JsonSerializable(typeof(IdempotencyOptions))]
[JsonSerializable(typeof(Usage))]
[JsonSerializable(typeof(ContainerCredentialsResponse))]
[JsonSerializable(typeof(string))]
[JsonSerializable(typeof(long))]
[JsonSerializable(typeof(int))]
[JsonSerializable(typeof(bool))]
[JsonSerializable(typeof(Dictionary<string, JsonElement>))]
internal sealed partial class MeterHoldJsonContext : JsonSerializerContext
{
}
