"""Bounded OpenAI Responses transport for the existing loopback DSH profile."""
from __future__ import annotations

import ctypes
from ctypes import wintypes
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
from threading import Event, Lock, Thread
import time
from urllib.parse import urlsplit
from urllib.request import getproxies

MODEL = "gpt-6-luna"
EFFORT = "medium"
MAX_INPUT = 922_000
MAX_OUTPUT = 128_000
MAX_WIRE = 1_000_000
# Nanodollars per token, pinned to the Standard model card on 2026-11-20.
INPUT_RATE, CACHE_RATE, OUTPUT_RATE = 100, 10, 500
PRICE_SOURCE = "https://developers.openai.com/api/docs/models/gpt-6-luna"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def save(path, value):
    path.write_bytes(json.dumps(value, indent=2, ensure_ascii=False).encode("utf-8") + b"\n")


def require(condition, code):
    if not condition:
        raise ValueError(code)


def load_key(path=None):
    """Read an API key from this process or a Windows-user-encrypted file."""
    if path is None:
        key = os.environ.get("OPENAI_API_KEY", "")
    else:
        require(os.name == "nt", "DPAPI_REQUIRES_WINDOWS")

        class Blob(ctypes.Structure):
            _fields_ = [("length", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]

        encrypted = Path(path).read_bytes()
        buffer = (ctypes.c_ubyte * len(encrypted)).from_buffer_copy(encrypted)
        incoming, outgoing = Blob(len(encrypted), buffer), Blob()
        crypt = ctypes.WinDLL("crypt32", use_last_error=True)
        crypt.CryptUnprotectData.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p,
                                            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
        crypt.CryptUnprotectData.restype = wintypes.BOOL
        require(crypt.CryptUnprotectData(ctypes.byref(incoming), None, None, None, None, 1, ctypes.byref(outgoing)),
                "DPAPI_DECRYPT_FAILED")
        try:
            key = ctypes.string_at(outgoing.data, outgoing.length).decode("utf-8")
        finally:
            ctypes.memset(outgoing.data, 0, outgoing.length)
            kernel = ctypes.WinDLL("kernel32")
            kernel.LocalFree.argtypes = [ctypes.c_void_p]
            kernel.LocalFree(outgoing.data)
    require(re.fullmatch(r"sk-[A-Za-z0-9_-]{16,500}", key or "") is not None, "OPENAI_API_KEY_REQUIRED")
    return key


class Budget:
    """Reserve maximum possible cost durably before every upstream dispatch."""
    def __init__(self, path, limit_nanos=5_000_000_000, max_requests=120, *, guard="premium", concurrent=1):
        require(0 < limit_nanos <= 5_000_000_000, "BUDGET_OUTSIDE_AUTHORIZATION")
        require(guard in {"premium", "standard"} and type(concurrent) is int and 1 <= concurrent <= 3
                and type(max_requests) is int and 1 <= max_requests <= 12000, "INVALID_BUDGET_POLICY")
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.lock = Lock()
        self.limit, self.max_requests = limit_nanos, max_requests
        self.guard, self.concurrent = guard, concurrent
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY CHECK(id=1), specification TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS requests (
              id INTEGER PRIMARY KEY, state TEXT NOT NULL, reserved INTEGER NOT NULL, accounted INTEGER NOT NULL, estimated INTEGER,
              input_tokens INTEGER, cached_tokens INTEGER, output_tokens INTEGER, response_id TEXT,
              request_bytes INTEGER NOT NULL, response_bytes INTEGER, elapsed_ms INTEGER, error TEXT);
        """)
        policy = json.dumps([MODEL, EFFORT, limit_nanos, max_requests, INPUT_RATE, CACHE_RATE, OUTPUT_RATE, guard, concurrent])
        row = self.db.execute("SELECT specification FROM policy WHERE id=1").fetchone()
        require(row is None or row[0] == policy, "REGISTERED_BUDGET_CHANGED")
        if row is None:
            self.db.execute("INSERT INTO policy VALUES(1,?)", (policy,))
            self.db.commit()

    def reserve(self, output_bound, request_bytes):
        require(type(output_bound) is int and 1 <= output_bound <= MAX_OUTPUT, "OUTPUT_BOUND_INVALID")
        # Reserve full model input capacity, with long-context and Fast-rate premiums.
        # The submitted request selects Standard; premiums make admission conservative.
        reserve = MAX_INPUT * INPUT_RATE * 4 + output_bound * OUTPUT_RATE * 3
        if self.guard == "standard":
            reserve = (MAX_INPUT * INPUT_RATE * 5 // 2 + output_bound * OUTPUT_RATE * 3 // 2) * 11 // 10
        with self.lock, self.db:
            self.db.execute("BEGIN IMMEDIATE")
            count, used = self.db.execute("SELECT COUNT(*),COALESCE(SUM(accounted),0) FROM requests").fetchone()
            unknown = self.db.execute("SELECT COUNT(*) FROM requests WHERE state='unknown'").fetchone()[0]
            pending = self.db.execute("SELECT COUNT(*) FROM requests WHERE state='reserved'").fetchone()[0]
            require(unknown == 0 and pending < self.concurrent, "UNSETTLED_UPSTREAM_REQUEST")
            require(count < self.max_requests and used + reserve <= self.limit, "MODEL_BUDGET_EXHAUSTED")
            return self.db.execute(
                "INSERT INTO requests(state,reserved,accounted,request_bytes) VALUES('reserved',?,?,?)",
                (reserve, reserve, request_bytes)).lastrowid

    def settle(self, identity, usage, response_id, response_bytes, elapsed_ms):
        total = usage["input_tokens"]
        cached = usage.get("input_tokens_details", {}).get("cached_tokens", 0)
        output = usage["output_tokens"]
        require(all(type(value) is int and value >= 0 for value in (total, cached, output))
                and cached <= total <= MAX_INPUT and output <= MAX_OUTPUT, "UPSTREAM_USAGE_INVALID")
        cost = (total - cached) * INPUT_RATE + cached * CACHE_RATE + output * OUTPUT_RATE
        if total > 272000:
            cost = ((total - cached) * INPUT_RATE + cached * CACHE_RATE) * 2 + output * OUTPUT_RATE * 3 // 2
        accounted = total * INPUT_RATE * 4 + output * OUTPUT_RATE * 3
        if self.guard == "standard":
            # Cache writes are not split out in these Responses usage frames. Admit
            # every uncached token at the write rate and include the regional premium.
            input_ceiling = (total - cached) * INPUT_RATE * 5 // 4 + cached * CACHE_RATE
            ceiling = input_ceiling + output * OUTPUT_RATE
            if total > 272000:
                ceiling = input_ceiling * 2 + output * OUTPUT_RATE * 3 // 2
            accounted = (ceiling * 11 + 9) // 10
        with self.lock, self.db:
            row = self.db.execute("SELECT state,reserved FROM requests WHERE id=?", (identity,)).fetchone()
            require(row is not None and row[0] == "reserved" and accounted <= row[1], "COST_RESERVATION_MISMATCH")
            self.db.execute("""UPDATE requests SET state='complete',accounted=?,estimated=?,input_tokens=?,cached_tokens=?,
                output_tokens=?,response_id=?,response_bytes=?,elapsed_ms=? WHERE id=?""",
                (accounted, cost, total, cached, output, response_id, response_bytes, elapsed_ms, identity))

    def uncertain(self, identity, error):
        with self.lock, self.db:
            self.db.execute("UPDATE requests SET state='unknown',error=? WHERE id=? AND state='reserved'",
                            (error, identity))

    def report(self):
        with self.lock:
            self.db.row_factory = sqlite3.Row
            rows = [dict(row) for row in self.db.execute("SELECT * FROM requests ORDER BY id")]
        return {"model": MODEL, "reasoning": EFFORT, "budgetUsd": self.limit / 1e9, "upstreamRequests": len(rows),
                "accountedUsd": sum(row["accounted"] for row in rows) / 1e9,
                "completedEstimatedUsd": sum(row["estimated"] for row in rows if row["state"] == "complete") / 1e9,
                "guard": ("uncached input at 4x Standard plus output at 3x; full input capacity reserved before dispatch"
                          if self.guard == "premium" else "Standard ceiling includes cache-write, regional and long-input premiums; full capacity reserved before dispatch"),
                "actualDebitUsd": None, "priceSource": PRICE_SOURCE, "requests": rows}

    def close(self):
        self.db.close()


def to_responses(chat):
    require(chat.get("model") == MODEL and chat.get("stream") is False, "MODEL_ROUTE_MISMATCH")
    require(set(chat) <= {"model", "messages", "tools", "stream", "max_tokens"}, "UNSUPPORTED_CHAT_FIELDS")
    output_bound = chat.get("max_tokens")
    require(type(output_bound) is int and 1 <= output_bound <= 16384, "OUTPUT_BOUND_INVALID")
    items = []
    for message in chat["messages"]:
        role, content = message["role"], message.get("content")
        if role == "tool":
            require(isinstance(content, str), "TOOL_OUTPUT_NOT_TEXT")
            items.append({"type": "function_call_output", "call_id": message["tool_call_id"], "output": content})
            continue
        require(role in {"system", "developer", "user", "assistant"}, "UNSUPPORTED_MESSAGE_ROLE")
        if content:
            require(isinstance(content, str), "MESSAGE_NOT_TEXT")
            items.append({"role": role, "content": content})
        for call in message.get("tool_calls", []):
            require(role == "assistant" and call["type"] == "function", "INVALID_FUNCTION_CALL")
            items.append({"type": "function_call", "call_id": call["id"],
                          "name": call["function"]["name"], "arguments": call["function"]["arguments"]})
    tools = []
    for declaration in chat.get("tools", []):
        function = declaration["function"]
        require(declaration["type"] == "function" and function["name"] in {"candidate_read", "candidate_write", "finish"},
                "UNREGISTERED_TOOL")
        tools.append({"type": "function", "name": function["name"], "description": function["description"],
                      "parameters": function["parameters"], "strict": False})
    return {"model": MODEL, "reasoning": {"effort": EFFORT}, "input": items, "tools": tools,
            "max_output_tokens": output_bound, "store": False, "stream": False, "service_tier": "default"}


def to_chat(response):
    require(response.get("model", "").startswith(MODEL) and response.get("service_tier", "default") == "default",
            "UPSTREAM_MODEL_OR_TIER_MISMATCH")
    require(response.get("status") in {"completed", "incomplete"}, "UPSTREAM_NOT_COMPLETED")
    calls, texts = [], []
    for item in response.get("output", []):
        if item["type"] == "function_call":
            calls.append({"id": item["call_id"], "type": "function",
                          "function": {"name": item["name"], "arguments": item["arguments"]}})
        elif item["type"] == "message":
            for block in item["content"]:
                if block["type"] == "output_text":
                    texts.append(block["text"])
        else:
            require(item["type"] == "reasoning", "UNSUPPORTED_RESPONSE_ITEM")
    usage = response["usage"]
    return {"id": response["id"], "model": response["model"],
            "choices": [{"index": 0, "finish_reason": "length" if response["status"] == "incomplete"
                         else "tool_calls" if calls else "stop",
                         "message": {"role": "assistant", "content": "\n".join(texts) or None, "tool_calls": calls}}],
            "usage": {"prompt_tokens": usage["input_tokens"], "completion_tokens": usage["output_tokens"],
                      "prompt_tokens_details": {"cached_tokens": usage.get("input_tokens_details", {}).get("cached_tokens", 0)}}}


class Gateway:
    def __init__(self, root, key, budget, *, timeout=120):
        self.root, self.key, self.budget, self.timeout = root, key, budget, timeout
        self.stopped = Event()

    def forward(self, chat, peer):
        require(not self.stopped.is_set(), "GATEWAY_STOPPED")
        body = encode(to_responses(chat))
        require(len(body) <= MAX_WIRE, "REQUEST_OVER_LIMIT")
        try:
            identity = self.budget.reserve(chat["max_tokens"], len(body))
        except ValueError:
            self.stopped.set()
            raise
        save(self.root / f"request-{identity:04}.json", json.loads(body))
        start = time.monotonic()
        connection = None
        done = Event()
        phase = "PROXY_SETUP"
        try:
            proxy = getproxies().get("https")
            if proxy:
                address = urlsplit(proxy)
                require(address.scheme == "http" and address.hostname in {"127.0.0.1", "localhost"}
                        and not address.username and address.port is not None, "UNSUPPORTED_NETWORK_PROXY")
                connection = http.client.HTTPSConnection(address.hostname, address.port, timeout=self.timeout,
                                                         context=ssl.create_default_context())
                connection.set_tunnel("api.openai.com", 443)
            else:
                connection = http.client.HTTPSConnection("api.openai.com", timeout=self.timeout)

            def cancel_disconnected():
                from select import select
                while not done.wait(0.1):
                    try:
                        ready, _, _ = select([peer], [], [], 0)
                        if ready and not peer.recv(1, socket.MSG_PEEK):
                            if connection.sock:
                                connection.sock.shutdown(socket.SHUT_RDWR)
                            return
                    except OSError:
                        return

            watcher = Thread(target=cancel_disconnected, daemon=True)
            watcher.start()
            phase = "TLS_CONNECT"
            connection.connect()
            phase = "SEND_REQUEST"
            connection.request("POST", "/v1/responses", body=body,
                               headers={"Authorization": "Bearer " + self.key, "Content-Type": "application/json"})
            phase = "READ_RESPONSE"
            response = connection.getresponse()
            raw = response.read(MAX_WIRE + 1)
            require(len(raw) <= MAX_WIRE, "RESPONSE_OVER_LIMIT")
            if response.status != 200:
                # Upstream error messages may echo credentials; persist only HTTP status.
                raise ValueError("UPSTREAM_HTTP_" + str(response.status))
            result = json.loads(raw)
            require(result.get("usage") is not None, "UPSTREAM_USAGE_MISSING")
            require(result["usage"]["output_tokens"] <= chat["max_tokens"], "UPSTREAM_OUTPUT_BOUND_EXCEEDED")
            converted = to_chat(result)
            self.budget.settle(identity, result["usage"], result["id"], len(raw), round((time.monotonic() - start) * 1000))
            save(self.root / f"response-{identity:04}.json", result)
            save(self.root / "budget.json", self.budget.report())
            return converted
        except Exception as error:
            code = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[A-Z0-9_]+", str(error)) else type(error).__name__.upper() + "_AT_" + phase
            self.budget.uncertain(identity, code)
            self.stopped.set()
            save(self.root / "budget.json", self.budget.report())
            raise ValueError(code) from None
        finally:
            done.set()
            if connection:
                connection.close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            require(self.path == "/v1/chat/completions", "UNKNOWN_ROUTE")
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= MAX_WIRE and not self.headers.get("Authorization"), "INVALID_LOCAL_REQUEST")
            value = self.server.gateway.forward(json.loads(self.rfile.read(size)), self.connection)
            raw, status = encode(value), 200
        except Exception as error:
            safe = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[A-Z0-9_]+", str(error)) else type(error).__name__
            raw, status = encode({"error": {"message": safe}}), 502
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


def server_for(gateway, port=0):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.gateway = gateway
    return server
