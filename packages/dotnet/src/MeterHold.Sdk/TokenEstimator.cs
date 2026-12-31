using System;
using System.Text;

namespace MeterHold.Sdk;

/// <summary>
/// Conservative UTF-8 byte-based token estimator matching <c>@meterhold/sdk</c> and Python <c>meterhold</c>.
/// </summary>
public static class TokenEstimator
{
    /// <summary>
    /// Estimates token count from UTF-8 text using <c>ceil(utf8ByteCount / 3.5)</c>.
    /// </summary>
    /// <param name="text">Input or generated text.</param>
    /// <returns>Estimated non-negative token count.</returns>
    public static int EstimateFromText(string? text)
    {
        if (string.IsNullOrEmpty(text))
        {
            return 0;
        }

        var byteCount = Encoding.UTF8.GetByteCount(text);
        return (int)Math.Ceiling(byteCount / 3.5d);
    }
}
