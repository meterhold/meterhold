using Microsoft.Extensions.Logging;

namespace MeterHold.Sdk.Extensions.AI;

internal static partial class MeterHoldLog
{
    [LoggerMessage(
        EventId = 1001,
        Level = LogLevel.Information,
        Message = "MeterHold downgraded model from {RequestedModel} to {ApprovedModel} for reservation {ReservationId}")]
    public static partial void ModelDowngraded(
        ILogger logger,
        string requestedModel,
        string approvedModel,
        string reservationId);

    [LoggerMessage(
        EventId = 1002,
        Level = LogLevel.Warning,
        Message = "MeterHold triggered single-turn salvage using model {ApprovedModel} with tools disabled for reservation {ReservationId}")]
    public static partial void SalvageTriggered(
        ILogger logger,
        string approvedModel,
        string reservationId);
}
