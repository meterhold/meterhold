# meterhold

Zero-dependency Python 3.11+ SDK for MeterHold pre-execution LLM and paid-tool budget enforcement.

## Installation

```bash
pip install meterhold
# Optional extras:
pip install "meterhold[async]"  # httpx-backed AsyncMeterHoldClient
pip install "meterhold[aws]"    # botocore fallback for AWS SSO / IMDSv2 / IRSA
```

## Quick Start

```python
from meterhold import MeterHoldClient

with MeterHoldClient("https://abc123.lambda-url.us-west-2.on.aws", sigv4=True) as gate:
    with gate.cap(tenant_id="acme", model="gpt-5.2", max_output_tokens=512) as view:
        # Execute LLM call with view.approved_model
        view.settle(input_tokens=180, output_tokens=94)
```

## License and trademarks

The source code in this package is released under the [MIT License](./LICENSE).

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
