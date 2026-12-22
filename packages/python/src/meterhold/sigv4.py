"""Zero-dependency AWS SigV4 request signer, endpoint target inference, and credential chain."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import threading
import urllib.parse
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal

from ._http_pool import KeepAliveHttpPool
from .errors import MeterHoldConfigError, MeterHoldUnavailableError

AwsServiceLiteral = Literal["lambda", "execute-api"]

_LAMBDA_URL_HOST_RE = re.compile(r"\.lambda-url\.([a-z0-9-]+)\.on\.aws$")
_EXECUTE_API_HOST_RE = re.compile(r"\.execute-api\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$")
_BAD_PERCENT_RE = re.compile(r"%(?![0-9a-fA-F]{2})")
_MULTI_SPACE_RE = re.compile(r"[ \t]+")

ALLOWED_CONTAINER_CREDENTIAL_HOSTS: frozenset[str] = frozenset(
    {
        "169.254.170.2",
        "169.254.170.23",
        "127.0.0.1",
        "::1",
        "[::1]",
        "localhost",
    }
)


@dataclass(frozen=True, slots=True)
class AwsCredentials:
    """Immutable AWS IAM / STS signing credentials."""

    access_key_id: str
    secret_access_key: str
    session_token: str | None = None

    @property
    def accessKeyId(self) -> str:  # noqa: N802
        return self.access_key_id

    @property
    def secretAccessKey(self) -> str:  # noqa: N802
        return self.secret_access_key

    @property
    def sessionToken(self) -> str | None:  # noqa: N802
        return self.session_token


def infer_aws_endpoint_target(url: str) -> tuple[AwsServiceLiteral, str | None]:
    """Infer SigV4 (service, region) from Lambda Function URL or API Gateway hostnames."""
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").lower()
    lambda_match = _LAMBDA_URL_HOST_RE.search(host)
    if lambda_match:
        return ("lambda", lambda_match.group(1))
    api_match = _EXECUTE_API_HOST_RE.search(host)
    if api_match:
        return ("execute-api", api_match.group(1))
    return ("execute-api", None)


def sign_aws_request(
    method: str,
    url: str,
    headers: Mapping[str, str] | None,
    body: str | bytes,
    region: str,
    service: str,
    credentials: AwsCredentials,
    now: datetime | str | None = None,
) -> dict[str, str]:
    """Sign an HTTP request with AWS SigV4 (including lowercase UTF-8 x-amz-content-sha256)."""
    timestamp = _resolve_utc_datetime(now)
    amz_date = timestamp.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = amz_date[:8]

    body_bytes = body.encode("utf-8") if isinstance(body, str) else body
    body_hash = hashlib.sha256(body_bytes).hexdigest()

    parsed = urllib.parse.urlsplit(url)
    normalized_headers: dict[str, str] = {}
    if headers:
        for name, value in headers.items():
            normalized_headers[name.lower()] = _MULTI_SPACE_RE.sub(" ", value.strip())

    normalized_headers["host"] = _format_host_header(parsed)
    normalized_headers["x-amz-date"] = amz_date
    normalized_headers.setdefault("x-amz-content-sha256", body_hash)
    if credentials.session_token:
        normalized_headers["x-amz-security-token"] = credentials.session_token

    sorted_names = sorted(normalized_headers.keys())
    canonical_headers = "".join(f"{name}:{normalized_headers[name]}\n" for name in sorted_names)
    signed_headers = ";".join(sorted_names)

    canonical_request = "\n".join(
        [
            method.upper(),
            _canonical_path(parsed.path),
            _canonical_query(parsed.query),
            canonical_headers,
            signed_headers,
            normalized_headers["x-amz-content-sha256"],
        ]
    )

    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    canonical_hash = hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()
    string_to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, canonical_hash])

    key = _derive_signing_key(credentials.secret_access_key, date_stamp, region, service)
    signature = hmac.new(key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    authorization = (
        f"AWS4-HMAC-SHA256 Credential={credentials.access_key_id}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )
    return {
        **normalized_headers,
        "Authorization": authorization,
    }


def resolve_aws_credentials_provider(
    credentials: AwsCredentials | Callable[[], AwsCredentials] | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    http_pool: KeepAliveHttpPool | None = None,
    clock: Callable[[], datetime] | None = None,
) -> Callable[[], AwsCredentials]:
    """Resolve the 5-step AWS credential chain for SigV4 signing."""
    env = os.environ if environ is None else environ
    now_fn = clock if clock is not None else (lambda: datetime.now(timezone.utc))

    # 1. Explicit AwsCredentials object or callable () -> AwsCredentials
    if credentials is not None:
        if isinstance(credentials, AwsCredentials):
            _validate_creds(credentials)
            return lambda: credentials
        if callable(credentials):
            def _explicit_callable() -> AwsCredentials:
                resolved = credentials()
                _validate_creds(resolved)
                return resolved

            return _explicit_callable
        raise MeterHoldConfigError(
            "credentials must be an AwsCredentials instance or a zero-arg callable returning AwsCredentials"
        )

    # 2. Static environment variables
    env_access_key = env.get("AWS_ACCESS_KEY_ID", "").strip()
    env_secret_key = env.get("AWS_SECRET_ACCESS_KEY", "").strip()
    if env_access_key or env_secret_key:
        if not env_access_key or not env_secret_key:
            raise MeterHoldConfigError(
                "Both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set for static AWS credentials"
            )
        env_session_token = env.get("AWS_SESSION_TOKEN", "").strip() or None
        static_creds = AwsCredentials(
            access_key_id=env_access_key,
            secret_access_key=env_secret_key,
            session_token=env_session_token,
        )
        return lambda: static_creds

    # 3. ECS / Fargate / EKS Pod Identity container credentials
    rel_uri = env.get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "").strip()
    full_uri = env.get("AWS_CONTAINER_CREDENTIALS_FULL_URI", "").strip()
    if rel_uri or full_uri:
        target_url = _validate_container_credentials_url(rel_uri=rel_uri, full_uri=full_uri)
        return _create_container_credentials_provider(
            target_url=target_url,
            environ=env,
            http_pool=http_pool,
            clock=now_fn,
        )

    # 4. Cached botocore.session.Session instance (created once per client)
    try:
        import botocore.session as botocore_session  # type: ignore[import-not-found]
    except ImportError as exc:
        # 5. Actionable MeterHoldConfigError when no credential source is available
        raise MeterHoldConfigError(
            "No AWS credentials found for SigV4 signing. Configure AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, "
            "ECS/EKS container credentials, pass explicit credentials=..., or install botocore via: "
            'pip install "meterhold[aws]"'
        ) from exc

    session = botocore_session.Session()
    session_lock = threading.Lock()

    def _botocore_provider() -> AwsCredentials:
        with session_lock:
            resolver = session.get_credentials()
        if resolver is None:
            raise MeterHoldConfigError(
                "No AWS credentials could be resolved from botocore session. Configure IAM credentials "
                'or pass explicit credentials=... (pip install "meterhold[aws]").'
            )
        frozen = resolver.get_frozen_credentials()
        access_key = getattr(frozen, "access_key", None)
        secret_key = getattr(frozen, "secret_key", None)
        token = getattr(frozen, "token", None)
        if not access_key or not secret_key:
            raise MeterHoldConfigError(
                "Resolved botocore credentials were empty. Configure IAM credentials or pass explicit credentials."
            )
        return AwsCredentials(
            access_key_id=str(access_key),
            secret_access_key=str(secret_key),
            session_token=str(token) if token else None,
        )

    return _botocore_provider


def _validate_container_credentials_url(*, rel_uri: str, full_uri: str) -> str:
    if rel_uri:
        if rel_uri.startswith("//") or "://" in rel_uri:
            raise MeterHoldConfigError(
                f"Invalid AWS_CONTAINER_CREDENTIALS_RELATIVE_URI {rel_uri!r}: must be a relative path"
            )
        normalized_rel = rel_uri if rel_uri.startswith("/") else f"/{rel_uri}"
        candidate = f"http://169.254.170.2{normalized_rel}"
    else:
        candidate = full_uri

    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in candidate):
        raise MeterHoldConfigError("Control characters or whitespace are not permitted in container credentials URI")

    parsed = urllib.parse.urlsplit(candidate)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise MeterHoldConfigError(
            f"Disallowed scheme {parsed.scheme!r} in container credentials URI; only http/https allowed"
        )
    if parsed.username is not None or parsed.password is not None:
        raise MeterHoldConfigError("Userinfo is not permitted in container credentials URI")

    hostname = (parsed.hostname or "").lower()
    if hostname not in ALLOWED_CONTAINER_CREDENTIAL_HOSTS:
        raise MeterHoldConfigError(
            f"Disallowed AWS_CONTAINER_CREDENTIALS_FULL_URI host {hostname!r}; strictly allowed hosts are "
            "169.254.170.2, 169.254.170.23, 127.0.0.1, ::1, [::1], or localhost"
        )
    return candidate


def _create_container_credentials_provider(
    *,
    target_url: str,
    environ: Mapping[str, str],
    http_pool: KeepAliveHttpPool | None,
    clock: Callable[[], datetime],
) -> Callable[[], AwsCredentials]:
    lock = threading.Lock()
    cached_creds: AwsCredentials | None = None
    refresh_at: datetime | None = None

    def _read_auth_token() -> str | None:
        inline_token = environ.get("AWS_CONTAINER_AUTHORIZATION_TOKEN", "").strip()
        if inline_token:
            if "\r" in inline_token or "\n" in inline_token:
                raise MeterHoldConfigError("Invalid CR/LF in AWS_CONTAINER_AUTHORIZATION_TOKEN")
            return inline_token

        token_file = environ.get("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "").strip()
        if token_file:
            try:
                content = Path(token_file).read_text(encoding="utf-8").strip()
            except OSError as exc:
                raise MeterHoldConfigError(
                    f"Unable to read AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE {token_file!r}: {exc}"
                ) from exc
            if "\r" in content or "\n" in content:
                raise MeterHoldConfigError("Invalid CR/LF in AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE contents")
            return content or None
        return None

    def _provider() -> AwsCredentials:
        nonlocal cached_creds, refresh_at
        now = clock()
        if cached_creds is not None and (refresh_at is None or now < refresh_at):
            return cached_creds

        with lock:
            now = clock()
            if cached_creds is not None and (refresh_at is None or now < refresh_at):
                return cached_creds

            req_headers: dict[str, str] = {"Accept": "application/json"}
            auth_token = _read_auth_token()
            if auth_token:
                req_headers["Authorization"] = auth_token

            if http_pool is not None:
                resp = http_pool.request("GET", target_url, headers=req_headers, timeout_s=2.0)
            else:
                req_headers["Connection"] = "close"
                with KeepAliveHttpPool(max_idle_per_origin=1) as ephemeral_pool:
                    resp = ephemeral_pool.request("GET", target_url, headers=req_headers, timeout_s=2.0)

            if resp.status != 200:
                raise MeterHoldUnavailableError(
                    "CONTAINER_CREDENTIALS_ERROR",
                    resp.status,
                    {},
                    message=f"Container credentials endpoint returned HTTP {resp.status}",
                )

            try:
                payload: Any = json.loads(resp.body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise MeterHoldUnavailableError(
                    "CONTAINER_CREDENTIALS_ERROR",
                    resp.status,
                    {},
                    message="Container credentials endpoint returned invalid JSON",
                ) from exc

            if not isinstance(payload, Mapping):
                raise MeterHoldUnavailableError(
                    "CONTAINER_CREDENTIALS_ERROR",
                    resp.status,
                    {},
                    message="Container credentials response was not a JSON object",
                )

            access_key = payload.get("AccessKeyId")
            secret_key = payload.get("SecretAccessKey")
            session_token = payload.get("Token") or payload.get("SessionToken")
            expiration_raw = payload.get("Expiration")

            if not isinstance(access_key, str) or not access_key or not isinstance(secret_key, str) or not secret_key:
                raise MeterHoldUnavailableError(
                    "CONTAINER_CREDENTIALS_ERROR",
                    resp.status,
                    {},
                    message="Container credentials response missing AccessKeyId or SecretAccessKey",
                )

            if isinstance(expiration_raw, str) and expiration_raw.strip():
                exp_dt = _resolve_utc_datetime(expiration_raw)
                next_refresh: datetime | None = exp_dt - timedelta(seconds=60)
            else:
                next_refresh = now + timedelta(seconds=300)

            resolved = AwsCredentials(
                access_key_id=access_key,
                secret_access_key=secret_key,
                session_token=str(session_token) if session_token else None,
            )
            cached_creds = resolved
            refresh_at = next_refresh
            return resolved

    return _provider


def _validate_creds(creds: AwsCredentials) -> None:
    if not isinstance(creds, AwsCredentials) or not creds.access_key_id or not creds.secret_access_key:
        raise MeterHoldConfigError("AwsCredentials requires non-empty access_key_id and secret_access_key")


def _resolve_utc_datetime(now: datetime | str | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if isinstance(now, str):
        iso = now[:-1] + "+00:00" if now.endswith("Z") else now
        parsed = datetime.fromisoformat(iso)
        return parsed.astimezone(timezone.utc) if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def _format_host_header(parsed: urllib.parse.SplitResult) -> str:
    hostname = parsed.hostname or ""
    host_part = f"[{hostname}]" if ":" in hostname and not hostname.startswith("[") else hostname
    scheme = parsed.scheme.lower()
    default_port = 443 if scheme == "https" else (80 if scheme == "http" else None)
    port = parsed.port
    if port is not None and port != default_port:
        return f"{host_part}:{port}"
    return host_part


def _encode_rfc3986(value: str) -> str:
    return urllib.parse.quote(value, safe="-._~")


def _safe_decode_uri_component(segment: str) -> str:
    if _BAD_PERCENT_RE.search(segment):
        return segment
    try:
        return urllib.parse.unquote(segment, encoding="utf-8", errors="strict")
    except UnicodeDecodeError:
        return segment


def _canonical_path(pathname: str) -> str:
    path = pathname if pathname else "/"
    normalized = "/".join(_encode_rfc3986(_safe_decode_uri_component(seg)) for seg in path.split("/"))
    return normalized or "/"


def _canonical_query(query: str) -> str:
    if not query:
        return ""
    pairs = [
        (_encode_rfc3986(key), _encode_rfc3986(val))
        for key, val in urllib.parse.parse_qsl(query, keep_blank_values=True)
    ]
    pairs.sort(key=lambda pair: (pair[0], pair[1]))
    return "&".join(f"{key}={val}" for key, val in pairs)


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _derive_signing_key(secret: str, date_stamp: str, region: str, service: str) -> bytes:
    k_date = _hmac_sha256(f"AWS4{secret}".encode("utf-8"), date_stamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, service)
    return _hmac_sha256(k_service, "aws4_request")
