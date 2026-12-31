using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Outbound <see cref="DelegatingHandler"/> that automatically propagates the active <see cref="MeterHoldContext"/>
/// (<c>meterhold-tenant</c>, <c>meterhold-root-run</c>, <c>meterhold-root-cap</c>) as W3C <c>baggage</c> headers on microservice HTTP calls.
/// </summary>
public sealed class MeterHoldBaggageHandler : DelegatingHandler
{
    /// <inheritdoc />
    protected override Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(request);

        var ctx = MeterHoldContext.Current;
        if (ctx is not null &&
            !string.IsNullOrWhiteSpace(ctx.TenantId) &&
            !string.IsNullOrWhiteSpace(ctx.RootRunId))
        {
            var mhBaggage = MeterHoldBaggage.Format(ctx.TenantId, ctx.RootRunId, ctx.MaxRootRunMicroUsd);
            if (request.Headers.TryGetValues("baggage", out var existingValues))
            {
                var preserved = new List<string>();
                foreach (var header in existingValues)
                {
                    foreach (var member in header.Split(',', StringSplitOptions.RemoveEmptyEntries))
                    {
                        var trimmed = member.Trim();
                        if (!trimmed.StartsWith("meterhold-", StringComparison.Ordinal))
                        {
                            preserved.Add(trimmed);
                        }
                    }
                }

                preserved.Add(mhBaggage);
                request.Headers.Remove("baggage");
                request.Headers.TryAddWithoutValidation("baggage", string.Join(',', preserved));
            }
            else
            {
                request.Headers.TryAddWithoutValidation("baggage", mhBaggage);
            }
        }

        return base.SendAsync(request, cancellationToken);
    }
}
