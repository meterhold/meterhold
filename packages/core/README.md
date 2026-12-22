# @meterhold/core

Pure TypeScript domain engine for MeterHold: integer micro-USD ceiling math, total-context `>200K` long-context scaling (`scaleLongContext`), single-sourced `DEFAULT_RATE_CARD`, 3-turn identical/ping-pong loop detector, RFC 8785 JCS canonicalization, W3C `baggage` parsing, Zod wire schemas, and the deterministic `InMemoryBudgetRepository`. Zero `@aws-sdk/*`, `node:http`, or `fetch` imports (enforced by ESLint guardrails).

## Documentation

- [MeterHold Documentation Hub](https://github.com/meterhold/meterhold/blob/main/docs/README.md)
- [ADR-0001: Two-Phase DynamoDB Ledger & GAAP Semantics](https://github.com/meterhold/meterhold/blob/main/docs/adr/0001-in-vpc-two-phase-dynamodb-ledger-and-zero-proxy-custody.md)
- [OpenAPI 3.1 Contract](https://github.com/meterhold/meterhold/blob/main/openapi.yaml)

## License and trademarks

The source code in this package is released under the [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
