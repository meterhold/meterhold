# Overhead benchmark

`compare-overhead.mjs` prints two local numbers:

- JSON bytes for a spendgate reserve body versus a proxy body that also carries the prompt
- p50 CPU time for the five-dimension integer ceiling, in the same process

It does not call AWS. The deployed reserve is one DynamoDB `TransactWriteItems` in your region. Run this script to see payload and math cost, then time a deployed `/v1/reserve` before you quote latency.

```powershell
node benchmarks/compare-overhead.mjs
```
