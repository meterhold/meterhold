"""Thread-safe keep-alive HTTP/HTTPS connection pool built on Python stdlib http.client."""

from __future__ import annotations

import http.client
import queue
import socket
import ssl
import threading
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass
from types import TracebackType

from .errors import MeterHoldConfigError, MeterHoldUnavailableError

OriginKey = tuple[str, str, int]

_STALE_SOCKET_ERRORS = (
    http.client.RemoteDisconnected,
    BrokenPipeError,
    ConnectionResetError,
    ConnectionAbortedError,
    EOFError,
    ssl.SSLEOFError,
    ssl.SSLZeroReturnError,
)


@dataclass(frozen=True, slots=True)
class HttpResponse:
    """Completed HTTP response read completely from a pooled connection."""

    status: int
    headers: dict[str, str]
    body: bytes


class KeepAliveHttpPool:
    """Thread-safe LIFO keep-alive HTTP/1.1 connection pool keyed by (scheme, host, port)."""

    def __init__(
        self,
        max_idle_per_origin: int = 16,
        *,
        ssl_context: ssl.SSLContext | None = None,
    ) -> None:
        if max_idle_per_origin < 1:
            raise MeterHoldConfigError("max_idle_per_origin must be >= 1")
        self._max_idle = max_idle_per_origin
        self._ssl_context = ssl_context if ssl_context is not None else ssl.create_default_context()
        self._lock = threading.Lock()
        self._pools: dict[OriginKey, queue.LifoQueue[http.client.HTTPConnection]] = {}
        self._closed = False

    def __enter__(self) -> KeepAliveHttpPool:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()

    def close(self) -> None:
        """Close all idle pooled sockets and prevent further idle retention."""
        with self._lock:
            self._closed = True
            queues = list(self._pools.values())
            self._pools.clear()

        for origin_queue in queues:
            while True:
                try:
                    conn = origin_queue.get_nowait()
                except queue.Empty:
                    break
                self._safe_close(conn)

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        body: bytes | str | None = None,
        timeout_s: float = 3.0,
        idempotent: bool | None = None,
    ) -> HttpResponse:
        """Send an HTTP/HTTPS request, reusing idle sockets and retrying idempotent calls once on stale EOF/reset."""
        origin, target = self._parse_url(url)
        body_bytes = body.encode("utf-8") if isinstance(body, str) else body
        effective_idempotent = (
            method.upper() in ("GET", "HEAD", "OPTIONS", "PUT", "DELETE")
            if idempotent is None
            else bool(idempotent)
        )

        req_headers: dict[str, str] = {}
        has_connection_header = False
        if headers:
            for key, val in headers.items():
                req_headers[key] = val
                if key.lower() == "connection":
                    has_connection_header = True
        if not has_connection_header:
            req_headers["Connection"] = "keep-alive"

        conn, reused = self._checkout(origin, timeout_s)
        try:
            return self._send_once(origin, conn, method, target, body_bytes, req_headers)
        except _STALE_SOCKET_ERRORS as exc:
            self._safe_close(conn)
            if not reused or not effective_idempotent:
                raise self._map_transport_error(exc) from exc
        except (TimeoutError, socket.timeout, OSError, http.client.HTTPException) as exc:
            self._safe_close(conn)
            raise self._map_transport_error(exc) from exc

        # Reused idle socket hit EOF/reset; retry exactly once on a fresh connection.
        fresh_conn = self._create_connection(origin, timeout_s)
        try:
            return self._send_once(origin, fresh_conn, method, target, body_bytes, req_headers)
        except (TimeoutError, socket.timeout, OSError, http.client.HTTPException, EOFError) as exc:
            self._safe_close(fresh_conn)
            raise self._map_transport_error(exc) from exc

    def _send_once(
        self,
        origin: OriginKey,
        conn: http.client.HTTPConnection,
        method: str,
        target: str,
        body_bytes: bytes | None,
        req_headers: dict[str, str],
    ) -> HttpResponse:
        conn.request(method.upper(), target, body=body_bytes, headers=req_headers)
        resp = conn.getresponse()
        raw_body = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}

        conn_tokens = [tok.strip().lower() for tok in resp_headers.get("connection", "").split(",")]
        req_conn_tokens = [
            tok.strip().lower()
            for k, v in req_headers.items()
            if k.lower() == "connection"
            for tok in v.split(",")
        ]
        should_close = (
            bool(resp.will_close)
            or "close" in conn_tokens
            or "close" in req_conn_tokens
            or conn.sock is None
        )
        if should_close:
            self._safe_close(conn)
        else:
            self._return_idle(origin, conn)

        return HttpResponse(status=resp.status, headers=resp_headers, body=raw_body)

    def _checkout(self, origin: OriginKey, timeout_s: float) -> tuple[http.client.HTTPConnection, bool]:
        origin_queue = self._get_or_create_queue(origin)
        if origin_queue is not None:
            while True:
                try:
                    conn = origin_queue.get_nowait()
                except queue.Empty:
                    break
                if conn.sock is None:
                    self._safe_close(conn)
                    continue
                conn.timeout = timeout_s
                try:
                    conn.sock.settimeout(timeout_s)
                except OSError:
                    self._safe_close(conn)
                    continue
                return conn, True
        return self._create_connection(origin, timeout_s), False

    def _get_or_create_queue(
        self,
        origin: OriginKey,
    ) -> queue.LifoQueue[http.client.HTTPConnection] | None:
        with self._lock:
            if self._closed:
                raise MeterHoldUnavailableError("POOL_CLOSED", 0, {}, message="HTTP pool is closed")
            existing = self._pools.get(origin)
            if existing is None:
                existing = queue.LifoQueue(maxsize=self._max_idle)
                self._pools[origin] = existing
            return existing

    def _return_idle(self, origin: OriginKey, conn: http.client.HTTPConnection) -> None:
        with self._lock:
            if self._closed:
                origin_queue = None
            else:
                origin_queue = self._pools.get(origin)
                if origin_queue is None:
                    origin_queue = queue.LifoQueue(maxsize=self._max_idle)
                    self._pools[origin] = origin_queue

        if origin_queue is None:
            self._safe_close(conn)
            return

        try:
            origin_queue.put_nowait(conn)
        except queue.Full:
            self._safe_close(conn)

    def _create_connection(self, origin: OriginKey, timeout_s: float) -> http.client.HTTPConnection:
        scheme, host, port = origin
        if scheme == "https":
            return http.client.HTTPSConnection(
                host,
                port,
                timeout=timeout_s,
                context=self._ssl_context,
            )
        return http.client.HTTPConnection(host, port, timeout=timeout_s)

    @staticmethod
    def _parse_url(url: str) -> tuple[OriginKey, str]:
        parsed = urllib.parse.urlsplit(url)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise MeterHoldConfigError(f"Unsupported URL scheme {parsed.scheme!r} in {url!r}")
        host = parsed.hostname
        if not host:
            raise MeterHoldConfigError(f"Missing hostname in URL {url!r}")
        try:
            port = parsed.port or (443 if scheme == "https" else 80)
        except ValueError as exc:
            raise MeterHoldConfigError(f"Invalid port in URL {url!r}") from exc
        path = parsed.path if parsed.path else "/"
        target = f"{path}?{parsed.query}" if parsed.query else path
        return (scheme, host, port), target

    @staticmethod
    def _map_transport_error(exc: BaseException) -> MeterHoldUnavailableError:
        if isinstance(exc, (TimeoutError, socket.timeout)):
            return MeterHoldUnavailableError("TIMEOUT", 0, {}, message=str(exc) or "TIMEOUT")
        return MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message=str(exc) or "UNAVAILABLE")

    @staticmethod
    def _safe_close(conn: http.client.HTTPConnection) -> None:
        try:
            conn.close()
        except Exception:
            pass
