"""Zero-dependency Python 3.11+ SDK for MeterHold budget enforcement."""

from __future__ import annotations

from ._default_rate_card import DEFAULT_RATE_CARD, RATE_CARD_AS_OF
from ._http_pool import HttpResponse, KeepAliveHttpPool
from .baggage import MeterHoldBaggage, format_meterhold_baggage, parse_meterhold_baggage
from .client import AsyncMeterHoldClient, MeterHoldClient, salvage_reserve_body
from .errors import (
    MeterHoldConfigError,
    MeterHoldDeniedError,
    MeterHoldError,
    MeterHoldUnavailableError,
    is_loop_or_run_cap,
)
from .hash_step import hash_step
from .lease import (
    AsyncReservationLease,
    ReservationLease,
    wrap_async_iterator,
    wrap_iterator,
)
from .sigv4 import (
    ALLOWED_CONTAINER_CREDENTIAL_HOSTS,
    AwsCredentials,
    infer_aws_endpoint_target,
    resolve_aws_credentials_provider,
    sign_aws_request,
)
from .tokens import (
    MEDIA_BLOCK_ESTIMATED_TOKENS,
    estimate_tokens,
    estimate_tokens_from_text,
)
from .types import (
    ActiveTenantStatusLiteral,
    CapResult,
    CostCategory,
    FallbackModelPolicy,
    HoldActionResult,
    LeaseView,
    LoopPolicy,
    ReserveResponse,
    SettlementReceipt,
    TenantStatusLiteral,
    TenantStatusResponse,
    UnavailablePolicy,
    Usage,
)

__version__ = "0.5.0"

__all__ = [
    "ALLOWED_CONTAINER_CREDENTIAL_HOSTS",
    "DEFAULT_RATE_CARD",
    "MEDIA_BLOCK_ESTIMATED_TOKENS",
    "RATE_CARD_AS_OF",
    "ActiveTenantStatusLiteral",
    "AsyncMeterHoldClient",
    "AsyncReservationLease",
    "AwsCredentials",
    "CapResult",
    "CostCategory",
    "FallbackModelPolicy",
    "HoldActionResult",
    "HttpResponse",
    "KeepAliveHttpPool",
    "LeaseView",
    "LoopPolicy",
    "MeterHoldBaggage",
    "MeterHoldClient",
    "MeterHoldConfigError",
    "MeterHoldDeniedError",
    "MeterHoldError",
    "MeterHoldUnavailableError",
    "ReservationLease",
    "ReserveResponse",
    "SettlementReceipt",
    "TenantStatusLiteral",
    "TenantStatusResponse",
    "UnavailablePolicy",
    "Usage",
    "__version__",
    "estimate_tokens",
    "estimate_tokens_from_text",
    "format_meterhold_baggage",
    "hash_step",
    "infer_aws_endpoint_target",
    "is_loop_or_run_cap",
    "parse_meterhold_baggage",
    "resolve_aws_credentials_provider",
    "salvage_reserve_body",
    "sign_aws_request",
    "wrap_async_iterator",
    "wrap_iterator",
]
