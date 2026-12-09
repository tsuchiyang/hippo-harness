"""Budget and Responses translation checks without network or credentials."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("responses_gateway", Path(__file__).with_name("responses_gateway.py"))
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class GatewayChecks(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "budget.sqlite"
        self.budget = gateway.Budget(self.path)

    def tearDown(self):
        self.budget.close()
        self.temp.cleanup()

    def test_reservation_survives_restart_and_blocks_unknown_cost(self):
        identity = self.budget.reserve(4096, 8000)
        self.budget.close()
        self.budget = gateway.Budget(self.path)
        self.assertGreater(self.budget.report()["accountedUsd"], 0)
        with self.assertRaisesRegex(ValueError, "UNSETTLED_UPSTREAM_REQUEST"):
            self.budget.reserve(4096, 8000)
        self.budget.uncertain(identity, "TIMEOUT")
        with self.assertRaisesRegex(ValueError, "UNSETTLED_UPSTREAM_REQUEST"):
            self.budget.reserve(4096, 8000)

    def test_small_budget_rejects_before_upstream_dispatch(self):
        self.budget.close()
        self.budget = gateway.Budget(Path(self.temp.name) / "small.sqlite", limit_nanos=1000)
        with self.assertRaisesRegex(ValueError, "MODEL_BUDGET_EXHAUSTED"):
            self.budget.reserve(4096, 8000)
        self.assertEqual(self.budget.report()["upstreamRequests"], 0)

    def test_cost_settlement_preserves_cache_split_and_conservative_cap(self):
        identity = self.budget.reserve(4096, 8000)
        self.budget.settle(identity, {"input_tokens": 1000, "output_tokens": 100,
                                     "input_tokens_details": {"cached_tokens": 800}}, "resp-fixture", 500, 30)
        result = self.budget.report()
        self.assertAlmostEqual(result["completedEstimatedUsd"], 0.000078)
        self.assertAlmostEqual(result["accountedUsd"], 0.00055)
        self.assertIsNone(result["actualDebitUsd"])
        self.budget.reserve(4096, 8000)

    def test_cached_tokens_cannot_exceed_total(self):
        identity = self.budget.reserve(4096, 8000)
        with self.assertRaisesRegex(ValueError, "UPSTREAM_USAGE_INVALID"):
            self.budget.settle(identity, {"input_tokens": 1, "output_tokens": 1,
                                         "input_tokens_details": {"cached_tokens": 2}}, "resp-invalid", 500, 30)
        self.assertEqual(self.budget.report()["requests"][0]["state"], "reserved")

    def test_standard_guard_reserves_concurrent_calls_before_dispatch(self):
        self.budget.close()
        self.budget = gateway.Budget(Path(self.temp.name) / "parallel.sqlite", limit_nanos=300_000_000,
                                     max_requests=8640, guard="standard", concurrent=3)
        first = self.budget.reserve(4096, 8000)
        with self.assertRaisesRegex(ValueError, "MODEL_BUDGET_EXHAUSTED"):
            self.budget.reserve(4096, 8000)
        self.assertEqual(self.budget.report()["upstreamRequests"], 1)
        self.budget.settle(first, {"input_tokens": 1000, "output_tokens": 100,
                                  "input_tokens_details": {"cached_tokens": 800}}, "resp-1", 500, 30)
        self.assertAlmostEqual(self.budget.report()["accountedUsd"], 0.0000913)
        second = self.budget.reserve(4096, 8000)
        self.budget.uncertain(second, "CONNECTION_LOST")
        with self.assertRaisesRegex(ValueError, "UNSETTLED_UPSTREAM_REQUEST"):
            self.budget.reserve(4096, 8000)

    def test_standard_guard_applies_long_context_prices(self):
        self.budget.close()
        self.budget = gateway.Budget(Path(self.temp.name) / "long.sqlite", guard="standard", concurrent=3)
        first = self.budget.reserve(4096, 8000)
        second = self.budget.reserve(4096, 8000)
        self.budget.settle(first, {"input_tokens": 300000, "output_tokens": 100,
                                  "input_tokens_details": {"cached_tokens": 200000}}, "resp-long", 500, 30)
        self.assertAlmostEqual(self.budget.report()["requests"][0]["accounted"] / 1e9, 0.0319825)
        self.budget.uncertain(second, "TIMEOUT")
        with self.assertRaisesRegex(ValueError, "UNSETTLED_UPSTREAM_REQUEST"):
            self.budget.reserve(4096, 8000)

    def test_translation_is_stateless_and_locks_model_effort_and_store(self):
        chat = {"model": gateway.MODEL, "stream": False, "max_tokens": 4096, "messages": [
            {"role": "system", "content": "Rules"},
            {"role": "user", "content": "Capsule"},
            {"role": "assistant", "content": None, "tool_calls": [
                {"type": "function", "id": "call-1", "function": {"name": "candidate_read", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "call-1", "content": "Accepted source"}],
            "tools": [{"type": "function", "function": {"name": "finish", "description": "Seal",
                                                       "parameters": {"type": "object"}}}]}
        wire = gateway.to_responses(chat)
        self.assertEqual(wire["reasoning"], {"effort": "medium"})
        self.assertEqual(wire["max_output_tokens"], 4096)
        self.assertFalse(wire["store"])
        self.assertNotIn("previous_response_id", wire)
        self.assertEqual(wire["input"][-1]["call_id"], "call-1")
        cold = gateway.to_responses({**chat, "messages": chat["messages"][:2]})
        self.assertEqual(len(cold["input"]), 2)
        with self.assertRaisesRegex(ValueError, "MODEL_ROUTE_MISMATCH"):
            gateway.to_responses({**chat, "model": "unapproved-model"})

    def test_response_preserves_call_identity_and_usage(self):
        response = {"id": "resp-fixture", "model": gateway.MODEL, "service_tier": "default", "status": "completed",
                    "output": [{"type": "reasoning", "summary": []},
                               {"type": "function_call", "call_id": "call-finish", "name": "finish", "arguments": "{}"}],
                    "usage": {"input_tokens": 1000, "output_tokens": 100, "input_tokens_details": {"cached_tokens": 800}}}
        chat = gateway.to_chat(response)
        self.assertEqual(chat["choices"][0]["message"]["tool_calls"][0]["id"], "call-finish")
        self.assertEqual(chat["usage"]["prompt_tokens"], 1000)
        self.assertEqual(chat["usage"]["completion_tokens"], 100)
        with self.assertRaisesRegex(ValueError, "UPSTREAM_MODEL_OR_TIER_MISMATCH"):
            gateway.to_chat({**response, "model": "unapproved-model"})


if __name__ == "__main__":
    unittest.main()
