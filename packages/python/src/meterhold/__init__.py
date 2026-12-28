"""Zero-dependency Python 3.11+ SDK for MeterHold budget enforcement."""

from __future__ import annotations

from ._default_rate_card import DEFAULT_RATE_CARD, RATE_CARD_AS_OF
from ._http_pool import HttpResponse, KeepAliveHttpPool
from .baggage import MeterHoldBaggage, format_meterhold_baggage, parse_meterhold_baggage
from .client import AsyncMeterHoldClient, MeterHoldClient, salvage_reserve_body
from .context import (
    MeterHoldContext,
    get_meterhold_context,
    get_typed_meterhold_context,
    meterhold_context,
)
from .errors import (
    MeterHoldConfigError,
    MeterHoldDeniedError,
    MeterHoldError,
    MeterHoldUnavailableError,
    is_loop_or_run_cap,
)
from .hash_step import hash_step
from .integrations import (
    MeterHoldAsgiMiddleware,
    get_current_lease_view,
    guard_agent_step,
    wrap_anthropic,
    wrap_async_anthropic,
    wrap_async_openai,
    wrap_bedrock,
    wrap_openai,
)
from .otel import record_reserve_attributes, record_settlement_attributes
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
from .tranche import (
    AsyncRunTranche,
    AsyncTrancheTransport,
    RunTranche,
    TrancheConfig,
    TrancheModelStats,
    TrancheSummaryV1,
    TrancheTransport,
    serialize_tranche_summary,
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
    ShadowDecision,
    ShadowReason,
    TenantStatusLiteral,
    TenantStatusResponse,
    UnavailablePolicy,
    Usage,
)

__version__ = "0.6.0"

__all__ = [
    "ALLOWED_CONTAINER_CREDENTIAL_HOSTS",
    "DEFAULT_RATE_CARD",
    "MEDIA_BLOCK_ESTIMATED_TOKENS",
    "RATE_CARD_AS_OF",
    "ActiveTenantStatusLiteral",
    "AsyncMeterHoldClient",
    "AsyncReservationLease",
    "AsyncRunTranche",
    "AsyncTrancheTransport",
    "AwsCredentials",
    "CapResult",
    "CostCategory",
    "FallbackModelPolicy",
    "HoldActionResult",
    "HttpResponse",
    "KeepAliveHttpPool",
    "LeaseView",
    "LoopPolicy",
    "MeterHoldAsgiMiddleware",
    "MeterHoldBaggage",
    "MeterHoldClient",
    "MeterHoldConfigError",
    "MeterHoldContext",
    "MeterHoldDeniedError",
    "MeterHoldError",
    "MeterHoldUnavailableError",
    "ReservationLease",
    "ReserveResponse",
    "RunTranche",
    "SettlementReceipt",
    "ShadowDecision",
    "ShadowReason",
    "TenantStatusLiteral",
    "TenantStatusResponse",
    "TrancheConfig",
    "TrancheModelStats",
    "TrancheSummaryV1",
    "TrancheTransport",
    "UnavailablePolicy",
    "Usage",
    "__version__",
    "estimate_tokens",
    "estimate_tokens_from_text",
    "format_meterhold_baggage",
    "get_current_lease_view",
    "get_meterhold_context",
    "get_typed_meterhold_context",
    "guard_agent_step",
    "hash_step",
    "infer_aws_endpoint_target",
    "is_loop_or_run_cap",
    "meterhold_context",
    "parse_meterhold_baggage",
    "record_reserve_attributes",
    "record_settlement_attributes",
    "resolve_aws_credentials_provider",
    "salvage_reserve_body",
    "serialize_tranche_summary",
    "sign_aws_request",
    "wrap_anthropic",
    "wrap_async_anthropic",
    "wrap_async_iterator",
    "wrap_async_openai",
    "wrap_bedrock",
    "wrap_iterator",
    "wrap_openai",
]
