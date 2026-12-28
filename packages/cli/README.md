# meterhold

Command-line toolkit for offline AI gross-margin replay, local development, tenant budget governance, AWS FinOps audits, and read-only stdio MCP operations.

## Commands

```bash
# Instant 60-second zero-network Margin Autopsy demo (built-in B2B sample -> offline HTML & Markdown)
npx meterhold@latest replay --sample --html ./margin-autopsy.html --markdown

# Run zero-network replay on your own OpenAI Usage CSV, Anthropic, Langfuse, LiteLLM, or Bedrock logs
npx meterhold@latest replay ./spend-logs.jsonl --unit-revenue-usd 99 --cap-usd 99 --revenue-map ./org-revenue.csv --html ./report.html

# Local in-memory HTTP server (enforce or shadow mode) & 3-turn loop-salvage demo (no AWS account required)
npx meterhold@latest demo
npx meterhold@latest dev --port 8787 --enforcement-mode shadow --trust-baggage

# Scaffold meterhold.config.json, meterhold.auto.tfvars.json & read-only editor MCP configs
npx meterhold@latest init --cursor --claude

# Inspect tenant status (including SHADOW counterfactual counters), toggle states, adjust caps, freeze/unfreeze
npx meterhold@latest status --tenant acme-corp --endpoint https://xyz.lambda-url.us-east-1.on.aws --sigv4
npx meterhold@latest status --tenant acme-corp --table meterhold-prod
npx meterhold@latest set-state --tenant acme-corp --state SHADOW --table meterhold-prod
npx meterhold@latest set-cap --tenant acme-corp --usd 250 --table meterhold-prod
npx meterhold@latest freeze --tenant acme-corp --table meterhold-prod
npx meterhold@latest unfreeze --tenant acme-corp --table meterhold-prod

# Zero-Scan CFO GAAP ledger export with CAP reconciliation (JSON or formula-safe RFC 4180 CSV)
npx meterhold@latest export-ledger --tenant acme-corp --period 2026-12 --category COGS --format csv --table meterhold-prod

# Read-only AWS FinOps audit & stdio MCP server (--allow-write off by default)
npx meterhold@latest audit --region us-east-1
npx meterhold@latest mcp --table meterhold-prod
```

## Documentation

- [MeterHold Documentation Hub](https://github.com/meterhold/meterhold/blob/main/docs/README.md)
- [Python SDK Guide (`pip install meterhold`)](https://github.com/meterhold/meterhold/blob/main/docs/guides/python-sdk.md)
- [Security Review & IAM Policies](https://github.com/meterhold/meterhold/blob/main/docs/SECURITY_REVIEW.md)
- [Changelog](https://github.com/meterhold/meterhold/blob/main/CHANGELOG.md)

## License and trademarks

The source code in this package is released under the [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
