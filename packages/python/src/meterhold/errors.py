"""MeterHold exception hierarchy and loop/run cap classification."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, TypeGuard


class MeterHoldError(Exception):
    """Base error raised by the MeterHold Python SDK."""

    code: str
    status: int
    body: dict[str, Any]

    def __init__(
        self,
        code: str,
        status: int = 0,
        body: Mapping[str, Any] | None = None,
        *,
        message: str | None = None,
    ) -> None:
        super().__init__(message if message is not None else code)
        self.code = code
        self.status = status
        self.body = dict(body) if body is not None else {}


class MeterHoldDeniedError(MeterHoldError):
    """Raised when MeterHold denies or rejects a reservation or settlement (HTTP 4xx)."""

    def __init__(
        self,
        code: str,
        status: int = 429,
        body: Mapping[str, Any] | None = None,
        *,
        message: str | None = None,
    ) -> None:
        super().__init__(code, status, body, message=message)


class MeterHoldUnavailableError(MeterHoldError):
    """Raised when the MeterHold service is unreachable, times out, or returns HTTP 5xx."""

    def __init__(
        self,
        code: str,
        status: int = 0,
        body: Mapping[str, Any] | None = None,
        *,
        message: str | None = None,
    ) -> None:
        super().__init__(code, status, body, message=message)


class MeterHoldConfigError(MeterHoldError):
    """Raised on invalid client configuration, disallowed SSRF hosts, or missing optional extras."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "CONFIG_ERROR",
        status: int = 0,
        body: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(code, status, body, message=message)


def is_loop_or_run_cap(error: object) -> TypeGuard[MeterHoldDeniedError]:
    """Return True when error is a MeterHoldDeniedError for LOOP_DETECTED or RUN_BUDGET_EXCEEDED."""
    return isinstance(error, MeterHoldDeniedError) and error.code in (
        "LOOP_DETECTED",
        "RUN_BUDGET_EXCEEDED",
    )
