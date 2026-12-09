"""Offline tests for credential scope, TLS origin, and Responses wire policy."""
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("composer_responses", Path(__file__).with_name("model_responses.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class ResponsesTests(unittest.TestCase):
    def test_direct_tls_and_loopback_connect_pin_the_same_verified_authority(self):
        for proxy in (None, "http://127.0.0.1:7890", "http://localhost:7890"):
            with self.subTest(proxy=proxy), patch.object(worker, "getproxies", return_value={"https": proxy}), \
                    patch.object(worker.http.client, "HTTPSConnection") as connection:
                result = worker.connection()
                args, kw = connection.call_args
                self.assertTrue(kw["context"].check_hostname)
                self.assertEqual(kw["context"].verify_mode, worker.ssl.CERT_REQUIRED)
                if proxy:
                    self.assertEqual(args, ("127.0.0.1", 7890))
                    result.set_tunnel.assert_called_once_with("api.openai.com", 443)
                else:
                    self.assertEqual(args, ("api.openai.com", 443))
                    result.set_tunnel.assert_not_called()

    def test_proxy_credentials_paths_and_non_loopback_authorities_are_rejected(self):
        for proxy in ("http://user@127.0.0.1:1234", "http://127.0.0.1:1234/other", "http://other.invalid:1234",
                      "https://127.0.0.1:1234", "http://127.0.0.1:1234?destination=other"):
            with self.subTest(proxy=proxy), patch.object(worker, "getproxies", return_value={"https": proxy}), \
                    patch.object(worker.http.client, "HTTPSConnection") as connection:
                with self.assertRaisesRegex(worker.ProviderError, "^OPENAI_PROXY_UNSUPPORTED$"):
                    worker.connection()
                connection.assert_not_called()

    def test_only_the_saved_dpapi_file_is_passed_to_the_original_reader(self):
        if worker.os.name != "nt":
            self.skipTest("Windows DPAPI selection")
        with patch.dict(worker.os.environ, {"LOCALAPPDATA": "C:/fixture", "OPENAI_API_KEY": "ignored",
                                           "HIPPO_OPENAI_PROFILE_KEY": ""}), \
                patch.object(worker.gateway, "load_key", return_value="fake") as load:
            self.assertEqual(worker.saved_key(), "fake")
            load.assert_called_once_with(Path("C:/fixture/HippocampusHarness/secrets/openai-api-key.dpapi"))

    @unittest.skipUnless(worker.os.name == "nt", "Windows DPAPI selection")
    def test_profile_key_takes_priority_and_does_not_fall_back_on_corruption(self):
        with TemporaryDirectory() as root:
            path = Path(root) / "openai-api-key.dpapi"
            legacy = Path(root) / "HippocampusHarness" / "secrets" / "openai-api-key.dpapi"
            with patch.dict(worker.os.environ, {"LOCALAPPDATA": root, "HIPPO_OPENAI_PROFILE_KEY": str(path)}), \
                    patch.object(worker.gateway, "load_key", return_value="fake") as load:
                self.assertEqual(worker.saved_key(), "fake")
                load.assert_called_once_with(legacy)
                load.reset_mock()
                path.write_bytes(b"protected bytes")
                self.assertEqual(worker.saved_key(), "fake")
                load.assert_called_once_with(path)
                load.reset_mock(side_effect=True)
                load.side_effect = ValueError
                with self.assertRaisesRegex(worker.ProviderError, "^SAVED_OPENAI_KEY_UNAVAILABLE$"):
                    worker.saved_key()
                load.assert_called_once_with(path)

    def test_scoped_wire_operations_never_follow_redirects_or_publish_error_bodies(self):
        key = Mock(return_value="offline-key")
        for status in (302, 307, 401, 429):
            connection = Mock()
            response = connection.getresponse.return_value
            response.status = status
            response.read.return_value = b'{"error":"echoed-credential"}'
            connect = Mock(return_value=connection)
            with self.subTest(status=status), self.assertRaisesRegex(worker.ProviderError, "^OPENAI_HTTP_" + str(status) + "$"):
                worker.dispatch({"operation": "list"}, get_key=key, connect=connect)
            connection.request.assert_called_once_with("GET", "/v1/models", body=None, headers={
                "Authorization": "Bearer offline-key", "Content-Type": "application/json"})
            response.read.assert_not_called()
            connect.assert_called_once_with()
            connection.close.assert_called_once_with()
        self.assertEqual(key.call_count, 4)

    def test_chat_and_catalog_accept_the_same_text_families_and_skip_review_media_and_embeddings(self):
        valid = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-astro",
                 "gpt-6-luna", "gpt-5.4", "gpt-5.4-mini-2026-01-02"]
        excluded = ["gpt-6.2-sol-review", "gpt-6.2-realtime", "gpt-6-audio", "gpt-5-embedding", "codex/product"]
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({"data": [{"id": model} for model in valid + excluded]}).encode()
        self.assertEqual(worker.dispatch({"operation": "list"}, get_key=lambda: "fixture", connect=lambda: conn), {"ids": valid})
        for model in valid:
            chat = {"model": model, "stream": False, "messages": [{"role": "user", "content": "question"}], "max_tokens": 128}
            response.read.return_value = json.dumps({
                "id": "resp-fixture", "model": model, "status": "completed",
                "usage": {"input_tokens": 12, "output_tokens": 5}, "output": [{
                    "type": "function_call", "name": "candidate_read", "call_id": "real-call-id", "arguments": "{}"}]}).encode()
            result = worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=lambda: conn)
            self.assertEqual(result["model"], model)
            self.assertEqual(result["choices"][0]["message"]["tool_calls"][0]["id"], "real-call-id")
            self.assertEqual(conn.request.call_args.args, ("POST", "/v1/responses"))
            payload = json.loads(conn.request.call_args.kwargs["body"])
            self.assertEqual(payload["model"], model)
            self.assertFalse(payload["store"])
            self.assertEqual(payload.get("reasoning"), {"effort": "medium"} if model == "gpt-6-luna" else None)
        for model in excluded:
            unused = Mock()
            with self.assertRaisesRegex(worker.ProviderError, "^OPENAI_REQUEST_INVALID$"):
                worker.dispatch({"operation": "chat", "chat": {**chat, "model": model}}, get_key=unused, connect=unused)
            unused.assert_not_called()

    def test_catalog_keeps_only_explicit_limits_and_unit_labelled_prices(self):
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({"data": [
            {"id": "gpt-6-luna", "context_window": 65536, "max_context_length": 131072, "max_output_tokens": 512,
             "pricing": {"currency": "USD", "unit": "per_million_tokens", "input": 1, "cached_input": 0.5,
                         "output": 2, "cache_write_30m": 1.5, "cache_write_12h": 0}},
            {"id": "gpt-6.2-sol", "context_length": True, "max_output_tokens": 4096, "pricing": {"input": 100}},
            {"id": "gpt-5.4", "context_window": "65536"},
            {"id": "gpt-image-1", "context_window": 65536},
        ]}).encode()
        self.assertEqual(worker.dispatch({"operation": "list"}, get_key=lambda: "fixture", connect=lambda: conn), {
            "ids": ["gpt-6-luna", "gpt-6.2-sol", "gpt-5.4"],
            "contextWindows": {"gpt-6-luna": 65536},
            "modelOptions": {
                "gpt-6-luna": {"maxOutput": 512, "input": 1, "cache": 0.5, "output": 2,
                               "cacheWrite30m": 1.5, "cacheWrite12h": 0},
                "gpt-6.2-sol": {"maxOutput": 4096},
            },
        })

    def test_requested_effort_is_on_the_wire_and_provider_counters_survive_conversion(self):
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 200
        model = "gpt-6.1-terra"
        chat = dict(model=model, stream=False, messages=[], tools=[], max_tokens=128, reasoning_effort="high")
        usage = {"input_tokens": 20, "output_tokens": 9, "output_tokens_details": {"reasoning_tokens": 7},
                 "input_tokens_details": {"cached_tokens": 2, "cache_write_tokens": 8}}
        raw = dict(id="offline", model=model, reasoning={"effort": "high"}, status="completed", usage=usage, output=[])
        response.read.return_value = json.dumps(raw).encode()
        result = worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=lambda: conn)
        self.assertEqual(json.loads(conn.request.call_args.kwargs["body"])["reasoning"], {"effort": "high"})
        self.assertEqual(result["usage"]["completion_tokens_details"], {"reasoning_tokens": 7})
        self.assertEqual(result["usage"]["prompt_tokens_details"], usage["input_tokens_details"])
        response.read.return_value = json.dumps({**raw, "reasoning": {"effort": "medium"}}).encode()
        with self.assertRaisesRegex(worker.ProviderError, "OPENAI_REASONING_MISMATCH"):
            worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=lambda: conn)

    def test_timed_out_count_allows_one_bounded_generation_and_never_replays_a_lost_reply(self):
        chat = dict(model="gpt-6-luna", stream=False, messages=[], tools=[], max_tokens=128)
        count, generate = Mock(), Mock()
        count.request.side_effect = TimeoutError()
        generate.getresponse.side_effect = ConnectionResetError()
        connect = Mock(side_effect=[count, generate])
        reserved, sent = [], Mock()
        with self.assertRaisesRegex(worker.ProviderError, "OPENAI_CONNECTION_FAILED"):
            worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=connect,
                            reserve=reserved.append, authorize=lambda wire: wire["sha256"], sent=sent)
        self.assertEqual(count.timeout, 12)
        self.assertEqual(count.request.call_args.args[1], "/v1/responses/input_tokens")
        generate.request.assert_called_once()
        self.assertEqual(generate.request.call_args.args[1], "/v1/responses")
        self.assertEqual(reserved[0]["countSource"], "utf8-bound")
        self.assertEqual(reserved[0]["input"], len(generate.request.call_args.kwargs["body"]))
        sent.assert_called_once()
        self.assertEqual(connect.call_count, 2)

    def test_unavailable_count_and_missing_usage_deliver_complete_text(self):
        model = "gpt-6.1-terra"
        chat = dict(model=model, stream=False, messages=[], tools=[], max_tokens=128)
        conn = Mock()
        unavailable, complete = Mock(status=404), Mock(status=200)
        complete.read.return_value = json.dumps({
            "id": "offline-no-usage", "model": model, "status": "completed",
            "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}],
        }).encode()
        conn.getresponse.side_effect = [unavailable, complete]
        reserved = []
        result = worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture",
                                 connect=lambda: conn, reserve=reserved.append,
                                 authorize=lambda request: request["sha256"])
        self.assertEqual(result["choices"][0]["message"]["content"], "ok")
        self.assertNotIn("usage", result)
        self.assertEqual(reserved[0]["countSource"], "utf8-bound")
        self.assertEqual(len(conn.request.call_args_list), 2)

    def test_native_project_declarations_reach_responses_with_original_parameters(self):
        tool = {"name": "edit", "description": "Edit a project file",
                "parameters": {"type": "object", "properties": {"file_path": {"type": "string"}}}}
        chat = {"model": "gpt-6-luna", "stream": False, "messages": [], "max_tokens": 128,
                "tools": [{"type": "function", "function": tool}]}
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({"model": chat["model"], "id": "offline",
            "status": "completed", "usage": {"input_tokens": 4, "output_tokens": 2},
            "output": [{"type": "function_call", "name": "edit", "call_id": "call-edit", "arguments": "{}"}]}).encode()
        result = worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=lambda: conn)
        self.assertEqual(json.loads(conn.request.call_args.kwargs["body"])["tools"], [{"type": "function", **tool, "strict": False}])
        self.assertEqual(result["choices"][0]["message"]["tool_calls"][0]["function"]["name"], "edit")

    def test_unknown_ipc_operations_cannot_select_a_url_or_decrypt_a_key(self):
        unused = Mock()
        for command in ({"operation": "list", "url": "http://other.invalid"}, {"operation": "get", "path": "/other"}):
            with self.assertRaisesRegex(worker.ProviderError, "^OPENAI_REQUEST_INVALID$"):
                worker.dispatch(command, get_key=unused, connect=unused)
        unused.assert_not_called()

    def test_desktop_long_input_reaches_the_transport_and_missing_cache_counter_remains_unknown(self):
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({
            "id": "resp-long", "model": "gpt-6-luna", "status": "completed",
            "usage": {"input_tokens": 900000, "output_tokens": 1},
            "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}]}).encode()
        chat = {"model": "gpt-6-luna", "stream": False, "max_tokens": 4096,
                "messages": [{"role": "user", "content": "alpha beta " * 330000}], "tools": []}
        result = worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=lambda: conn)
        self.assertGreater(len(conn.request.call_args.kwargs["body"]), 3000000)
        self.assertEqual(result["usage"], {"prompt_tokens": 900000, "completion_tokens": 1})

    def test_only_structured_overflow_is_reported_as_a_capacity_rejection(self):
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 400
        for code, expected in (("context_length_exceeded", "CONTEXT_WINDOW_EXCEEDED"), ("other", "OPENAI_HTTP_400")):
            response.read.return_value = json.dumps({"error": {"code": code}}).encode()
            with self.assertRaisesRegex(worker.ProviderError, "^" + expected + "$"):
                worker._exchange("POST", "/v1/responses", b"{}", lambda: "fixture", lambda: conn)

    def test_incomplete_generation_preserves_text_and_never_exports_partial_actions(self):
        conn = Mock()
        response = conn.getresponse.return_value
        response.status = 200
        model = "gpt-6-luna"
        chat = {"model": model, "stream": False, "max_tokens": 16_384, "messages": [], "tools": []}
        for reason, expected in (("max_output_tokens", "length"), ("content_filter", "incomplete")):
            with self.subTest(reason=reason):
                response.read.return_value = json.dumps({
                    "id": "resp-partial", "model": model, "status": "incomplete",
                    "incomplete_details": {"reason": reason},
                    "usage": {"input_tokens": 12, "output_tokens": 16_384},
                    "output": [
                        {"type": "message", "content": [{"type": "output_text", "text": "partial text"}]},
                        {"type": "function_call", "name": "write", "arguments": '{"file_path":'},
                    ],
                }).encode()
                result = worker.dispatch({"operation": "chat", "chat": chat}, get_key=lambda: "fixture", connect=lambda: conn)
                self.assertEqual(result["choices"][0]["finish_reason"], expected)
                self.assertEqual(result["choices"][0]["message"], {
                    "role": "assistant", "content": "partial text", "tool_calls": []})
                self.assertEqual(result["usage"]["completion_tokens"], 16_384)


if __name__ == "__main__":
    unittest.main()
