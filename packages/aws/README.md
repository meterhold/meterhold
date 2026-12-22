# @meterhold/aws

AWS adapters for MeterHold: single-table DynamoDB `TransactWriteItems` budget repository (zero `Scan`), EventBridge publisher, `x-amz-content-sha256` SigV4 `fetch` signer (`createSigV4Fetch` with automatic `lambda` / `execute-api` service & region inference), and same-account `inProcessTransport`. This is the only runtime npm package that depends on `@aws-sdk/*`.

## Usage

```ts
import { createMeterHold, createSigV4Fetch, defaultAwsCredentials, inProcessTransport } from "@meterhold/aws";
import { MeterHoldClient } from "@meterhold/sdk";

// Option A: IAM-signed HTTP requests to Lambda Function URL or API Gateway HTTP API
const signedGate = new MeterHoldClient({
  endpoint: process.env.METERHOLD_ENDPOINT!,
  fetchImpl: createSigV4Fetch({ credentials: defaultAwsCredentials }),
});

// Option B: Zero-HTTP in-process DynamoDB transport inside the same AWS account
const { repo } = createMeterHold({ tableName: "meterhold-prod", eventBusName: "meterhold-prod" });
const localGate = new MeterHoldClient({ transport: inProcessTransport(repo) });
```

## Documentation

- [DynamoDB Data Model & Streams Reference](https://github.com/meterhold/meterhold/blob/main/docs/DATA_MODEL.md)
- [Security Review & Least-Privilege IAM Policies](https://github.com/meterhold/meterhold/blob/main/docs/SECURITY_REVIEW.md)
- [MeterHold Overview](https://github.com/meterhold/meterhold#readme)

## License and trademarks

The source code in this package is released under the [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
