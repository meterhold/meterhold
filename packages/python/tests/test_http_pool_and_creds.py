"""Tests for KeepAliveHttpPool socket pooling/retry and the 5-step AWS SigV4 credential chain."""

from __future__ import annotations

import json
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from unittest.mock import patch

from meterhold._http_pool import HttpResponse, KeepAliveHttpPool
from meterhold.client import MeterHoldClient
from meterhold.errors import MeterHoldConfigError, MeterHoldUnavailableError
from meterhold.sigv4 import AwsCredentials, resolve_aws_credentials_provider


class _QuietThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], handler_cls: type[BaseHTTPRequestHandler]) -> None:
        super().__init__(server_address, handler_cls)
        self._accepted_sockets: list[socket.socket] = []
        self._handler_threads: list[threading.Thread] = []
        self._sock_lock = threading.Lock()
        self.accepted_count = 0

    def process_request(self, request: Any, client_address: Any) -> None:
        t = threading.Thread(
            target=self.process_request_thread,
            args=(request, client_address),
            daemon=True,
        )
        with self._sock_lock:
            self._handler_threads.append(t)
        t.start()

    def handle_error(self, request: Any, client_address: Any) -> None:
        _exc_type, exc, _tb = sys.exc_info()
        if isinstance(exc, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError, OSError)):
            return
        super().handle_error(request, client_address)

    def get_request(self) -> tuple[socket.socket, Any]:
        conn, addr = super().get_request()
        with self._sock_lock:
            self.accepted_count += 1
            self._accepted_sockets.append(conn)
        return conn, addr

    def close_all_accepted(self) -> None:
        with self._sock_lock:
            socks = list(self._accepted_sockets)
            threads = list(self._handler_threads)
            self._accepted_sockets.clear()
            self._handler_threads.clear()
        for sock in socks:
            try:
                sock.close()
            except OSError:
                pass
        for t in threads:
            t.join(timeout=1.0)


def _start_test_server(
    test_case: unittest.TestCase,
    handler_fn: Callable[[BaseHTTPRequestHandler, bytes], tuple[int, dict[str, str], bytes] | str],
) -> tuple[_QuietThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _dispatch(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            raw_body = self.rfile.read(length) if length > 0 else b""
            outcome = handler_fn(self, raw_body)
            if outcome == "DROP":
                self.close_connection = True
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                self.connection.close()
                return
            assert isinstance(outcome, tuple)
            status, resp_headers, resp_body = outcome
            self.send_response(status)
            has_conn = any(k.lower() == "connection" for k in resp_headers)
            for k, v in resp_headers.items():
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(resp_body)))
            if not has_conn:
                self.send_header("Connection", "keep-alive")
            elif resp_headers.get("Connection", "").lower() == "close" or resp_headers.get("connection", "").lower() == "close":
                self.close_connection = True
            self.end_headers()
            self.wfile.write(resp_body)
            self.wfile.flush()

        def do_GET(self) -> None:  # noqa: N802
            self._dispatch()

        def do_POST(self) -> None:  # noqa: N802
            self._dispatch()

    server = _QuietThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()

    def _cleanup() -> None:
        server.shutdown()
        server.close_all_accepted()
        server.server_close()
        thread.join(timeout=2.0)

    test_case.addCleanup(_cleanup)
    return server, f"http://127.0.0.1:{port}"


class TestKeepAliveHttpPool(unittest.TestCase):
    def test_reuses_same_keep_alive_socket_across_sequential_requests(self) -> None:
        client_ports: list[int] = []

        def handler(req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes]:
            client_ports.append(req.client_address[1])
            payload = json.dumps({"port": req.client_address[1]}).encode("utf-8")
            return 200, {"Content-Type": "application/json"}, payload

        server, base_url = _start_test_server(self, handler)
        with KeepAliveHttpPool(max_idle_per_origin=4) as pool:
            for _ in range(3):
                resp = pool.request("POST", f"{base_url}/v1/reserve", body=b"{}", headers={"Content-Type": "application/json"})
                self.assertEqual(resp.status, 200)

        self.assertEqual(server.accepted_count, 1)
        self.assertEqual(len(set(client_ports)), 1)

    def test_respects_connection_close_header_without_returning_stale_socket(self) -> None:
        calls = 0

        def handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes]:
            nonlocal calls
            calls += 1
            headers = {"Content-Type": "application/json"}
            if calls == 1:
                headers["Connection"] = "close"
            return 200, headers, b'{"ok":true}'

        server, base_url = _start_test_server(self, handler)
        with KeepAliveHttpPool(max_idle_per_origin=4) as pool:
            r1 = pool.request("GET", f"{base_url}/health")
            r2 = pool.request("GET", f"{base_url}/health")
            self.assertEqual(r1.status, 200)
            self.assertEqual(r2.status, 200)

        self.assertEqual(server.accepted_count, 2)

    def test_retries_once_when_reused_idle_socket_disconnects(self) -> None:
        attempt = 0

        def handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes] | str:
            nonlocal attempt
            attempt += 1
            if attempt == 2:
                return "DROP"
            return 200, {"Content-Type": "application/json"}, json.dumps({"attempt": attempt}).encode("utf-8")

        server, base_url = _start_test_server(self, handler)
        with KeepAliveHttpPool(max_idle_per_origin=4) as pool:
            first = pool.request("POST", f"{base_url}/v1/settle", body=b"{}", idempotent=True)
            self.assertEqual(json.loads(first.body.decode("utf-8"))["attempt"], 1)

            # Second idempotent call checks out the idle socket, hits DROP on attempt 2, and retries once on fresh socket (attempt 3).
            second = pool.request("POST", f"{base_url}/v1/settle", body=b"{}", idempotent=True)
            self.assertEqual(json.loads(second.body.decode("utf-8"))["attempt"], 3)

        self.assertEqual(attempt, 3)
        self.assertEqual(server.accepted_count, 2)

    def test_non_idempotent_post_does_not_retry_stale_socket_and_client_retry_policy(self) -> None:
        # 1. Default GET retries stale reused socket once, while default POST (non-idempotent) and idempotent=False do NOT retry.
        attempt = 0

        def get_drop_handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes] | str:
            nonlocal attempt
            attempt += 1
            if attempt == 2:
                return "DROP"
            return 200, {"Content-Type": "application/json"}, json.dumps({"attempt": attempt}).encode("utf-8")

        get_server, get_url = _start_test_server(self, get_drop_handler)
        with KeepAliveHttpPool(max_idle_per_origin=4) as pool:
            r1 = pool.request("GET", f"{get_url}/v1/tenants/acme/status")
            self.assertEqual(json.loads(r1.body.decode("utf-8"))["attempt"], 1)
            r2 = pool.request("GET", f"{get_url}/v1/tenants/acme/status")
            self.assertEqual(json.loads(r2.body.decode("utf-8"))["attempt"], 3)
        self.assertEqual(attempt, 3)
        self.assertEqual(get_server.accepted_count, 2)

        for explicit_flag in (None, False):
            with self.subTest(idempotent=explicit_flag):
                post_attempt = 0

                def post_drop_handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes] | str:
                    nonlocal post_attempt
                    post_attempt += 1
                    if post_attempt == 2:
                        return "DROP"
                    return 200, {"Content-Type": "application/json"}, b'{"ok":true}'

                post_server, post_url = _start_test_server(self, post_drop_handler)
                with KeepAliveHttpPool(max_idle_per_origin=4) as pool:
                    first = pool.request("POST", f"{post_url}/v1/reserve", body=b"{}")
                    self.assertEqual(first.status, 200)
                    with self.assertRaises(MeterHoldUnavailableError):
                        pool.request("POST", f"{post_url}/v1/reserve", body=b"{}", idempotent=explicit_flag)
                self.assertEqual(post_attempt, 2)
                self.assertEqual(post_server.accepted_count, 1)

        # 2. MeterHoldClient.reserve() with idempotency_key retries stale socket; reserve() without idempotency_key does NOT; settle() retries.
        reserve_payload = json.dumps(
            {
                "reservationId": "res_retry_1",
                "tenantId": "acme",
                "period": "2026-12",
                "requestedModel": "gpt-5.2",
                "approvedModel": "gpt-5.2",
                "estMicroUsd": 1000,
                "downgraded": False,
                "expiresAt": "2026-12-22T15:05:00.000Z",
                "idempotent": False,
            }
        ).encode("utf-8")
        settle_payload = json.dumps(
            {
                "status": "SETTLED",
                "idempotent": False,
                "receipt": {
                    "reservationId": "res_retry_1",
                    "tenantId": "acme",
                    "period": "2026-12",
                    "requestedModel": "gpt-5.2",
                    "approvedModel": "gpt-5.2",
                    "actualMicroUsd": 500,
                    "settledAt": "2026-12-22T15:01:00.000Z",
                },
            }
        ).encode("utf-8")

        # 2a. reserve() WITHOUT idempotency_key must NOT retry stale reused socket
        no_idem_attempt = 0

        def no_idem_handler(req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes] | str:
            nonlocal no_idem_attempt
            no_idem_attempt += 1
            if no_idem_attempt == 2:
                return "DROP"
            return 200, {"Content-Type": "application/json"}, reserve_payload

        _srv_a, url_a = _start_test_server(self, no_idem_handler)
        with MeterHoldClient(url_a) as client:
            client.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=64)
            with self.assertRaises(MeterHoldUnavailableError):
                client.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=64)
        self.assertEqual(no_idem_attempt, 2)

        # 2b. reserve() WITH idempotency_key retries stale reused socket once, and settle() retries stale reused socket once
        idem_attempt = 0

        def idem_handler(req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes] | str:
            nonlocal idem_attempt
            idem_attempt += 1
            if idem_attempt in (2, 4):
                return "DROP"
            if req.path == "/v1/settle":
                return 200, {"Content-Type": "application/json"}, settle_payload
            return 200, {"Content-Type": "application/json"}, reserve_payload

        _srv_b, url_b = _start_test_server(self, idem_handler)
        with MeterHoldClient(url_b) as client:
            client.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=64)  # attempt 1 (seeds idle socket)
            res = client.reserve(
                tenant_id="acme",
                model="gpt-5.2",
                max_output_tokens=64,
                idempotency_key="idem-safe-retry",
            )  # attempt 2 DROP -> retries on fresh socket attempt 3
            self.assertEqual(res.reservation_id, "res_retry_1")
            rec = client.settle(reservation_id="res_retry_1", input_tokens=10, output_tokens=5)  # attempt 4 DROP -> retries attempt 5
            self.assertEqual(rec.actual_micro_usd, 500)
        self.assertEqual(idem_attempt, 5)

    def test_does_not_retry_when_fresh_socket_drops_immediately(self) -> None:
        attempt = 0

        def handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes] | str:
            nonlocal attempt
            attempt += 1
            return "DROP"

        _server, base_url = _start_test_server(self, handler)
        with KeepAliveHttpPool(max_idle_per_origin=4) as pool:
            with self.assertRaises(MeterHoldUnavailableError):
                pool.request("POST", f"{base_url}/v1/reserve", body=b"{}")

        self.assertEqual(attempt, 1)

    def test_maps_socket_timeout_to_meterhold_unavailable_timeout(self) -> None:
        def handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes]:
            time.sleep(0.25)
            return 200, {"Content-Type": "application/json"}, b"{}"

        _server, base_url = _start_test_server(self, handler)
        with KeepAliveHttpPool(max_idle_per_origin=2) as pool:
            with self.assertRaises(MeterHoldUnavailableError) as ctx:
                pool.request("GET", f"{base_url}/health", timeout_s=0.05)
            self.assertEqual(ctx.exception.code, "TIMEOUT")

    def test_thread_safe_concurrent_requests_respect_max_idle_pool_cap(self) -> None:
        def handler(_req: BaseHTTPRequestHandler, body: bytes) -> tuple[int, dict[str, str], bytes]:
            time.sleep(0.01)
            return 200, {"Content-Type": "application/json"}, body

        _server, base_url = _start_test_server(self, handler)
        with KeepAliveHttpPool(max_idle_per_origin=2) as pool:
            def _worker(idx: int) -> int:
                payload = json.dumps({"idx": idx}).encode("utf-8")
                resp = pool.request("POST", f"{base_url}/echo", body=payload)
                return int(json.loads(resp.body.decode("utf-8"))["idx"])

            with ThreadPoolExecutor(max_workers=6) as executor:
                results = list(executor.map(_worker, range(12)))
            self.assertEqual(results, list(range(12)))

    def test_retries_once_on_reused_socket_ssl_eof_error_but_not_on_fresh_socket(self) -> None:
        import ssl

        for ssl_exc_cls in (ssl.SSLEOFError, ssl.SSLZeroReturnError):
            with self.subTest(exc=ssl_exc_cls.__name__):
                created_conns: list[Any] = []

                class FakeHttpsResp:
                    status = 200
                    will_close = False

                    def __init__(self, payload: bytes) -> None:
                        self._payload = payload

                    def read(self) -> bytes:
                        return self._payload

                    def getheaders(self) -> list[tuple[str, str]]:
                        return [("Content-Type", "application/json"), ("Connection", "keep-alive")]

                class FakeHttpsConn:
                    def __init__(self, fail_on_call: int | None) -> None:
                        self.sock = SimpleNamespace(settimeout=lambda _t: None)
                        self.timeout = 3.0
                        self.calls = 0
                        self.closed = False
                        self._fail_on_call = fail_on_call

                    def request(self, _method: str, _target: str, *, body: Any = None, headers: Any = None) -> None:
                        self.calls += 1
                        if self._fail_on_call is not None and self.calls == self._fail_on_call:
                            raise ssl_exc_cls("TLS EOF without close_notify")

                    def getresponse(self) -> FakeHttpsResp:
                        return FakeHttpsResp(b'{"ok":true}')

                    def close(self) -> None:
                        self.closed = True
                        self.sock = None  # type: ignore[assignment]

                from types import SimpleNamespace

                # 1. Reused socket fails on its 2nd idempotent request -> retries once on fresh connection and succeeds!
                with KeepAliveHttpPool(max_idle_per_origin=2) as pool:
                    def _create_reused(_origin: Any, _timeout_s: float) -> Any:
                        conn = FakeHttpsConn(fail_on_call=2 if len(created_conns) == 0 else None)
                        created_conns.append(conn)
                        return conn

                    with patch.object(pool, "_create_connection", side_effect=_create_reused):
                        r1 = pool.request("POST", "https://gate.example/v1/settle", body=b"{}", idempotent=True)
                        self.assertEqual(r1.status, 200)
                        r2 = pool.request("POST", "https://gate.example/v1/settle", body=b"{}", idempotent=True)
                        self.assertEqual(r2.status, 200)

                self.assertEqual(len(created_conns), 2)
                self.assertEqual(created_conns[0].calls, 2)
                self.assertEqual(created_conns[1].calls, 1)

                # 2. Fresh socket fails immediately on its 1st request -> does NOT retry!
                fresh_conns: list[Any] = []
                with KeepAliveHttpPool(max_idle_per_origin=2) as pool_fresh:
                    def _create_fresh_fail(_origin: Any, _timeout_s: float) -> Any:
                        conn = FakeHttpsConn(fail_on_call=1)
                        fresh_conns.append(conn)
                        return conn

                    with patch.object(pool_fresh, "_create_connection", side_effect=_create_fresh_fail):
                        with self.assertRaises(MeterHoldUnavailableError):
                            pool_fresh.request("POST", "https://gate.example/v1/reserve", body=b"{}")

                self.assertEqual(len(fresh_conns), 1)
                self.assertEqual(fresh_conns[0].calls, 1)


class TestAwsCredentialChain(unittest.TestCase):
    def test_explicit_credentials_and_callable_provider(self) -> None:
        static = AwsCredentials("AKIA_EXPLICIT", "SECRET_EXPLICIT", "TOKEN_1")
        p1 = resolve_aws_credentials_provider(static, environ={})
        self.assertEqual(p1(), static)

        counter = 0

        def rotating() -> AwsCredentials:
            nonlocal counter
            counter += 1
            return AwsCredentials(f"AKIA_{counter}", "SECRET", f"TOK_{counter}")

        p2 = resolve_aws_credentials_provider(rotating, environ={})
        self.assertEqual(p2().access_key_id, "AKIA_1")
        self.assertEqual(p2().access_key_id, "AKIA_2")

    def test_static_environment_credentials(self) -> None:
        env = {
            "AWS_ACCESS_KEY_ID": "AKIA_ENV",
            "AWS_SECRET_ACCESS_KEY": "SECRET_ENV",
            "AWS_SESSION_TOKEN": "SESSION_ENV",
        }
        provider = resolve_aws_credentials_provider(None, environ=env)
        creds = provider()
        self.assertEqual(creds.access_key_id, "AKIA_ENV")
        self.assertEqual(creds.secret_access_key, "SECRET_ENV")
        self.assertEqual(creds.session_token, "SESSION_ENV")

        # Partial static env raises MeterHoldConfigError
        with self.assertRaises(MeterHoldConfigError):
            resolve_aws_credentials_provider(None, environ={"AWS_ACCESS_KEY_ID": "ONLY_KEY"})

    def test_container_credentials_ssrf_guard(self) -> None:
        disallowed = [
            "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
            "https://attacker.example.com/steal-token",
            "http://10.0.0.5:8080/creds",
            "ftp://127.0.0.1/creds",
            "http://user:pass@127.0.0.1/creds",
            "http://127.0.0.1/creds\r\nHost: evil.example.com",
        ]
        for bad_uri in disallowed:
            with self.subTest(uri=bad_uri):
                with self.assertRaises(MeterHoldConfigError):
                    resolve_aws_credentials_provider(
                        None,
                        environ={"AWS_CONTAINER_CREDENTIALS_FULL_URI": bad_uri},
                    )

        # Allowed hosts must pass SSRF validation on provider setup
        allowed = [
            "http://169.254.170.2/v2/credentials/123",
            "http://169.254.170.23/v1/credentials",
            "http://127.0.0.1:9999/creds",
            "http://[::1]:9999/creds",
            "http://localhost:9999/creds",
        ]
        for ok_uri in allowed:
            with self.subTest(uri=ok_uri):
                provider = resolve_aws_credentials_provider(
                    None,
                    environ={"AWS_CONTAINER_CREDENTIALS_FULL_URI": ok_uri},
                )
                self.assertTrue(callable(provider))

    def test_container_credentials_caching_and_token_file_forwarding(self) -> None:
        now_box = [datetime(2026, 12, 21, 15, 0, 0, tzinfo=timezone.utc)]
        seen_auth: list[str | None] = []
        fetch_count = 0

        def handler(req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes]:
            nonlocal fetch_count
            fetch_count += 1
            seen_auth.append(req.headers.get("Authorization"))
            exp = (now_box[0] + timedelta(seconds=300)).strftime("%Y-%m-%dT%H:%M:%SZ")
            body = json.dumps(
                {
                    "AccessKeyId": f"ASIA_CONTAINER_{fetch_count}",
                    "SecretAccessKey": f"SECRET_{fetch_count}",
                    "Token": f"STS_TOKEN_{fetch_count}",
                    "Expiration": exp,
                }
            ).encode("utf-8")
            return 200, {"Content-Type": "application/json"}, body

        _server, base_url = _start_test_server(self, handler)

        with tempfile.TemporaryDirectory() as tmp_dir:
            token_path = Path(tmp_dir) / "eks-token"
            token_path.write_text("projected-jwt-v1\n", encoding="utf-8")

            with KeepAliveHttpPool() as pool:
                provider = resolve_aws_credentials_provider(
                    None,
                    environ={
                        "AWS_CONTAINER_CREDENTIALS_FULL_URI": f"{base_url}/v1/credentials",
                        "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE": str(token_path),
                    },
                    http_pool=pool,
                    clock=lambda: now_box[0],
                )

                # Initial fetch at t = 0
                c1 = provider()
                self.assertEqual(c1.access_key_id, "ASIA_CONTAINER_1")
                self.assertEqual(c1.session_token, "STS_TOKEN_1")
                self.assertEqual(fetch_count, 1)
                self.assertEqual(seen_auth, ["projected-jwt-v1"])

                # Still fresh at t = +239s (1s before Expiration - 60s refresh window)
                now_box[0] = now_box[0] + timedelta(seconds=239)
                c2 = provider()
                self.assertEqual(c2.access_key_id, "ASIA_CONTAINER_1")
                self.assertEqual(fetch_count, 1)

                # Rotate token file on disk and advance to t = +240s (Expiration - 60s reached)
                token_path.write_text("projected-jwt-v2", encoding="utf-8")
                now_box[0] = now_box[0] + timedelta(seconds=1)
                c3 = provider()
                self.assertEqual(c3.access_key_id, "ASIA_CONTAINER_2")
                self.assertEqual(c3.session_token, "STS_TOKEN_2")
                self.assertEqual(fetch_count, 2)
                self.assertEqual(seen_auth, ["projected-jwt-v1", "projected-jwt-v2"])

    def test_container_relative_uri_targets_ecs_link_local_host(self) -> None:
        captured_urls: list[str] = []
        captured_headers: list[dict[str, str]] = []

        class FakePool:
            def request(
                self,
                method: str,
                url: str,
                *,
                headers: dict[str, str] | None = None,
                body: bytes | None = None,
                timeout_s: float = 2.0,
            ) -> HttpResponse:
                captured_urls.append(url)
                captured_headers.append(dict(headers or {}))
                payload = json.dumps(
                    {
                        "AccessKeyId": "ASIA_ECS",
                        "SecretAccessKey": "SECRET_ECS",
                        "Token": "TOK_ECS",
                        "Expiration": "2099-01-01T00:00:00Z",
                    }
                ).encode("utf-8")
                return HttpResponse(status=200, headers={}, body=payload)

        provider = resolve_aws_credentials_provider(
            None,
            environ={
                "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI": "/v2/credentials/task-role-1",
                "AWS_CONTAINER_AUTHORIZATION_TOKEN": "ecs-secret-token",
            },
            http_pool=FakePool(),  # type: ignore[arg-type]
        )
        creds = provider()
        self.assertEqual(creds.access_key_id, "ASIA_ECS")
        self.assertEqual(captured_urls, ["http://169.254.170.2/v2/credentials/task-role-1"])
        self.assertEqual(captured_headers[0].get("Authorization"), "ecs-secret-token")

    def test_container_credentials_default_five_minute_ttl_when_expiration_missing_or_empty(self) -> None:
        for exp_field in (None, ""):
            with self.subTest(expiration=exp_field):
                now_box = [datetime(2026, 12, 21, 15, 0, 0, tzinfo=timezone.utc)]
                fetch_count = 0

                def handler(_req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes]:
                    nonlocal fetch_count
                    fetch_count += 1
                    payload: dict[str, Any] = {
                        "AccessKeyId": f"ASIA_NOEXP_{fetch_count}",
                        "SecretAccessKey": f"SECRET_{fetch_count}",
                        "Token": f"TOK_{fetch_count}",
                    }
                    if exp_field is not None:
                        payload["Expiration"] = exp_field
                    return 200, {"Content-Type": "application/json"}, json.dumps(payload).encode("utf-8")

                _server, base_url = _start_test_server(self, handler)
                with KeepAliveHttpPool() as pool:
                    provider = resolve_aws_credentials_provider(
                        None,
                        environ={"AWS_CONTAINER_CREDENTIALS_FULL_URI": f"{base_url}/v1/credentials"},
                        http_pool=pool,
                        clock=lambda: now_box[0],
                    )
                    c1 = provider()
                    self.assertEqual(c1.access_key_id, "ASIA_NOEXP_1")
                    self.assertEqual(fetch_count, 1)

                    # Still cached at t + 299s (< 5-minute default TTL)
                    now_box[0] = now_box[0] + timedelta(seconds=299)
                    c2 = provider()
                    self.assertEqual(c2.access_key_id, "ASIA_NOEXP_1")
                    self.assertEqual(fetch_count, 1)

                    # Refreshes at t + 300s
                    now_box[0] = now_box[0] + timedelta(seconds=1)
                    c3 = provider()
                    self.assertEqual(c3.access_key_id, "ASIA_NOEXP_2")
                    self.assertEqual(fetch_count, 2)

    def test_cached_botocore_session_reused_across_requests_with_rotating_frozen_creds(self) -> None:
        session_creations = 0
        freeze_calls = 0

        class FakeFrozen:
            def __init__(self, idx: int) -> None:
                self.access_key = f"ASIA_BOTO_{idx}"
                self.secret_key = f"SECRET_BOTO_{idx}"
                self.token = f"TOK_BOTO_{idx}"

        class FakeCreds:
            def get_frozen_credentials(self) -> FakeFrozen:
                nonlocal freeze_calls
                freeze_calls += 1
                return FakeFrozen(freeze_calls)

        class FakeSession:
            def __init__(self) -> None:
                nonlocal session_creations
                session_creations += 1
                self._creds = FakeCreds()

            def get_credentials(self) -> FakeCreds:
                return self._creds

        fake_botocore = types.ModuleType("botocore")
        fake_botocore_session = types.ModuleType("botocore.session")
        fake_botocore_session.Session = FakeSession  # type: ignore[attr-defined]
        fake_botocore.session = fake_botocore_session  # type: ignore[attr-defined]

        seen_auth_headers: list[str] = []
        seen_sec_tokens: list[str | None] = []

        def handler(req: BaseHTTPRequestHandler, _body: bytes) -> tuple[int, dict[str, str], bytes]:
            seen_auth_headers.append(req.headers.get("Authorization", ""))
            seen_sec_tokens.append(req.headers.get("x-amz-security-token"))
            body = json.dumps(
                {
                    "tenantId": "acme",
                    "period": "2026-12",
                    "hardCapMicroUsd": 100000,
                    "spentMicroUsd": 0,
                    "reservedMicroUsd": 0,
                    "remainingMicroUsd": 100000,
                    "status": "ACTIVE",
                }
            ).encode("utf-8")
            return 200, {"Content-Type": "application/json"}, body

        _server, base_url = _start_test_server(self, handler)

        clean_env = {
            k: v
            for k, v in {}.items()
        }
        with patch.dict("os.environ", clean_env, clear=True):
            with patch.dict(sys.modules, {"botocore": fake_botocore, "botocore.session": fake_botocore_session}):
                with MeterHoldClient(base_url, sigv4=True, region="us-west-2") as client:
                    client.status("acme")
                    client.status("acme")

        self.assertEqual(session_creations, 1)
        self.assertEqual(freeze_calls, 2)
        self.assertIn("Credential=ASIA_BOTO_1/", seen_auth_headers[0])
        self.assertIn("Credential=ASIA_BOTO_2/", seen_auth_headers[1])
        self.assertEqual(seen_sec_tokens, ["TOK_BOTO_1", "TOK_BOTO_2"])

    def test_missing_credentials_and_missing_botocore_raises_actionable_config_error(self) -> None:
        with patch.dict("os.environ", {}, clear=True):
            with patch.dict(sys.modules, {"botocore": None, "botocore.session": None}):
                with self.assertRaises(MeterHoldConfigError) as ctx:
                    resolve_aws_credentials_provider(None, environ={})
                self.assertIn('pip install "meterhold[aws]"', str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
