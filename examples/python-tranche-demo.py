"""Runnable MeterHold Python RunTranche demo against `meterhold dev`.

Usage:
  1. Start local server: npx meterhold dev --port 8787 --trust-baggage
  2. Run: PYTHONPATH=packages/python/src python examples/python-tranche-demo.py
"""

from __future__ import annotations

import os
from meterhold import MeterHoldClient, hash_step, meterhold_context


def main() -> None:
    endpoint = os.environ.get("METERHOLD_ENDPOINT", "http://127.0.0.1:8787")
    tenant_id = "example-py-tenant"

    with MeterHoldClient(endpoint) as gate:
        with meterhold_context(tenant_id=tenant_id, cost_category="COGS"):
            with gate.tranche(
                tenant_id=tenant_id,
                run_id="demo-agent-run-1",
                run_hard_cap_micro_usd=1_000_000,
                tranche_micro_usd=250_000,
                cost_category="COGS",
            ) as tranche:
                step1 = tranche.with_step(
                    {
                        "model": "claude-sonnet-4-5",
                        "estimated_input_tokens": 2_000,
                        "max_output_tokens": 1_000,
                        "step_fingerprint": hash_step(
                            {"toolName": "crm.search", "canonicalArgs": {"account": "acme"}}
                        ),
                        "on_loop_or_run_cap": "salvage-final-answer",
                    },
                    lambda view: {
                        "output": f"Completed step on {view.approved_model}",
                        "input_tokens": 1_800,
                        "output_tokens": 320,
                    },
                )
                print("Step 1:", step1["output"])

                search = tranche.hold_action(
                    {"action": "exa.search", "est_micro_usd": 10_000},
                    lambda: {"hits": 3},
                )
                print("Paid tool action:", search)

        status = gate.status(tenant_id)
        print("Reconciled tenant status:", status)


if __name__ == "__main__":
    main()
