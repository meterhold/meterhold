using System;
using System.Globalization;

namespace MeterHold.Sdk;

/// <summary>
/// Immutable, non-negative monetary amount expressed in integer micro-USD (<c>1 USD = 1,000,000 micro-USD</c>).
/// </summary>
public readonly record struct MicroUsd : IComparable<MicroUsd>
{
    /// <summary>
    /// Number of micro-USD in one US dollar.
    /// </summary>
    public const long MicroUsdPerUsd = 1_000_000L;

    /// <summary>
    /// Zero micro-USD.
    /// </summary>
    public static MicroUsd Zero => default;

    /// <summary>
    /// Raw non-negative micro-USD integer value.
    /// </summary>
    public long Value { get; }

    /// <summary>
    /// Initializes a new <see cref="MicroUsd"/> value.
    /// </summary>
    /// <param name="value">Non-negative integer micro-USD amount.</param>
    /// <exception cref="ArgumentOutOfRangeException">Thrown when <paramref name="value"/> is negative.</exception>
    public MicroUsd(long value)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(value);
        Value = value;
    }

    /// <summary>
    /// Creates a <see cref="MicroUsd"/> value from an integer micro-USD amount.
    /// </summary>
    /// <param name="microUsd">Non-negative integer micro-USD amount.</param>
    /// <returns>The validated <see cref="MicroUsd"/> instance.</returns>
    public static MicroUsd FromMicroUsd(long microUsd) => new(microUsd);

    /// <summary>
    /// Converts a non-negative US dollar amount to <see cref="MicroUsd"/> using ceiling rounding.
    /// </summary>
    /// <param name="usd">Non-negative amount in USD.</param>
    /// <returns>The rounded-up <see cref="MicroUsd"/> value.</returns>
    /// <exception cref="ArgumentOutOfRangeException">Thrown when <paramref name="usd"/> is negative.</exception>
    /// <exception cref="OverflowException">Thrown when the scaled value exceeds <see cref="long.MaxValue"/>.</exception>
    public static MicroUsd FromUsd(decimal usd)
    {
        if (usd < 0m)
        {
            throw new ArgumentOutOfRangeException(nameof(usd), usd, "USD amount must be non-negative.");
        }

        checked
        {
            var scaled = Math.Ceiling(usd * MicroUsdPerUsd);
            return new MicroUsd((long)scaled);
        }
    }

    /// <summary>
    /// Converts this value to an exact decimal USD representation.
    /// </summary>
    /// <returns>The value in USD.</returns>
    public decimal ToUsd() => (decimal)Value / MicroUsdPerUsd;

    /// <inheritdoc />
    public int CompareTo(MicroUsd other) => Value.CompareTo(other.Value);

    /// <summary>
    /// Adds two <see cref="MicroUsd"/> values with checked overflow detection.
    /// </summary>
    public static MicroUsd Add(MicroUsd left, MicroUsd right) => new(checked(left.Value + right.Value));

    /// <summary>
    /// Subtracts <paramref name="right"/> from <paramref name="left"/>, throwing on underflow.
    /// </summary>
    public static MicroUsd Subtract(MicroUsd left, MicroUsd right)
    {
        checked
        {
            var diff = left.Value - right.Value;
            if (diff < 0)
            {
                throw new OverflowException("MicroUsd subtraction resulted in a negative value.");
            }

            return new MicroUsd(diff);
        }
    }

    /// <summary>Adds two <see cref="MicroUsd"/> values.</summary>
    public static MicroUsd operator +(MicroUsd left, MicroUsd right) => Add(left, right);

    /// <summary>Subtracts two <see cref="MicroUsd"/> values.</summary>
    public static MicroUsd operator -(MicroUsd left, MicroUsd right) => Subtract(left, right);

    /// <summary>Returns <see langword="true"/> when <paramref name="left"/> is less than <paramref name="right"/>.</summary>
    public static bool operator <(MicroUsd left, MicroUsd right) => left.Value < right.Value;

    /// <summary>Returns <see langword="true"/> when <paramref name="left"/> is less than or equal to <paramref name="right"/>.</summary>
    public static bool operator <=(MicroUsd left, MicroUsd right) => left.Value <= right.Value;

    /// <summary>Returns <see langword="true"/> when <paramref name="left"/> is greater than <paramref name="right"/>.</summary>
    public static bool operator >(MicroUsd left, MicroUsd right) => left.Value > right.Value;

    /// <summary>Returns <see langword="true"/> when <paramref name="left"/> is greater than or equal to <paramref name="right"/>.</summary>
    public static bool operator >=(MicroUsd left, MicroUsd right) => left.Value >= right.Value;

    /// <inheritdoc />
    public override string ToString() =>
        string.Create(CultureInfo.InvariantCulture, $"{Value} micro-USD (${ToUsd():0.######})");
}
