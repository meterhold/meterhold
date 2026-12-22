"""Cross-language SigV4 and endpoint-inference conformance tests against spec/sigv4-vectors.json."""

from __future__ import annotations

import json
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from meterhold.sigv4 import AwsCredentials, infer_aws_endpoint_target, sign_aws_request

REPO_ROOT = Path(__file__).resolve().parents[3]
VECTORS_PATH = REPO_ROOT / "spec" / "sigv4-vectors.json"


def _load_vectors() -> dict[str, Any]:
    return json.loads(VECTORS_PATH.read_text(encoding="utf-8"))


class TestSigV4SpecVectors(unittest.TestCase):
    """Verify byte-for-byte conformance with spec/sigv4-vectors.json."""

    def test_all_shared_sigv4_vectors_match_field_for_field(self) -> None:
        doc = _load_vectors()
        self.assertEqual(doc["version"], 1)
        vectors = doc["vectors"]
        self.assertEqual(len(vectors), 5)
        self.assertIn("lambda-url-post-header-whitespace-collapse", [v["name"] for v in vectors])

        for vector in vectors:
            with self.subTest(vector=vector["name"]):
                service, region = infer_aws_endpoint_target(vector["url"])
                self.assertEqual(service, vector["expectedService"])
                self.assertEqual(region, vector["expectedRegion"])

                raw_creds = vector["credentials"]
                creds = AwsCredentials(
                    access_key_id=raw_creds["accessKeyId"],
                    secret_access_key=raw_creds["secretAccessKey"],
                    session_token=raw_creds.get("sessionToken"),
                )
                parsed_now = datetime.fromisoformat(vector["now"].replace("Z", "+00:00")).astimezone(
                    timezone.utc
                )

                signed_dt = sign_aws_request(
                    method=vector["method"],
                    url=vector["url"],
                    headers=vector["headers"],
                    body=vector["body"],
                    region=vector["region"],
                    service=vector["service"],
                    credentials=creds,
                    now=parsed_now,
                )
                self.assertDictEqual(signed_dt, vector["expectedHeaders"])

                # Also verify ISO-8601 string timestamp and UTF-8 bytes body parity.
                signed_bytes = sign_aws_request(
                    method=vector["method"],
                    url=vector["url"],
                    headers=vector["headers"],
                    body=vector["body"].encode("utf-8"),
                    region=vector["region"],
                    service=vector["service"],
                    credentials=creds,
                    now=vector["now"],
                )
                self.assertDictEqual(signed_bytes, vector["expectedHeaders"])

    def test_endpoint_target_inference_variants(self) -> None:
        self.assertEqual(
            infer_aws_endpoint_target("https://xyz.lambda-url.ap-southeast-2.on.aws/v1/reserve"),
            ("lambda", "ap-southeast-2"),
        )
        self.assertEqual(
            infer_aws_endpoint_target("https://id1.execute-api.cn-north-1.amazonaws.com.cn/prod/v1/reserve"),
            ("execute-api", "cn-north-1"),
        )
        self.assertEqual(
            infer_aws_endpoint_target("https://meterhold.corp.internal:8443/v1/settle"),
            ("execute-api", None),
        )

    def test_non_default_port_is_included_in_signed_host_header(self) -> None:
        creds = AwsCredentials(
            access_key_id="AKIAIOSFODNN7EXAMPLE",
            secret_access_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        )
        signed = sign_aws_request(
            method="POST",
            url="http://127.0.0.1:18080/v1/reserve",
            headers={"Content-Type": "application/json"},
            body="{}",
            region="us-east-1",
            service="execute-api",
            credentials=creds,
            now=datetime(2026, 12, 21, 15, 4, 5, tzinfo=timezone.utc),
        )
        self.assertEqual(signed["host"], "127.0.0.1:18080")
        self.assertNotIn("x-amz-security-token", signed)
        self.assertIn("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date", signed["Authorization"])


if __name__ == "__main__":
    unittest.main()
