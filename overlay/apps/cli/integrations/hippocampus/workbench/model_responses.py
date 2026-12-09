"""OpenAI metadata or one Responses request over parent-owned pipes."""
from __future__ import annotations

import hashlib
import http.client
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import ssl
import stat
import sys
import threading
from urllib.parse import urlsplit
from urllib.request import getproxies

_spec = importlib.util.spec_from_file_location(
    "hippo_responses_gateway", Path(__file__).resolve().parents[1] / "responses_gateway.py")
gateway = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gateway)

HOST = "api.openai.com"
DESKTOP_REQUEST_BYTES = 32 * 1024 * 1024
RESPONSES_MODEL = re.compile(
    r"gpt-[56](?:\.[0-9]{1,2})?(?:-(?:(?:luna|sol|astra|astro|terra)(?:-(?:mini|nano|pro))?|"
    r"mini|nano|pro|codex(?:-(?:mini|max|spark))?|chat-latest))?(?:-[0-9]{4}-[0-9]{2}-[0-9]{2})?")


class ProviderError(Exception):
    """Public codes only. Upstream bodies and network exception text stay private."""


def saved_key():
    if os.name != "nt":
        raise ProviderError("SAVED_OPENAI_KEY_UNAVAILABLE")
    try:
        profile = Path(os.environ.get("HIPPO_OPENAI_PROFILE_KEY", ""))
        if profile.is_absolute():
            try:
                metadata = profile.lstat()
            except FileNotFoundError:
                pass
            else:
                if not stat.S_ISREG(metadata.st_mode) or not metadata.st_size:
                    raise ValueError
                return gateway.load_key(profile)
        root = Path(os.environ.get("LOCALAPPDATA", ""))
        if not root.is_absolute():
            raise ValueError
        return gateway.load_key(root / "HippocampusHarness" / "secrets" / "openai-api-key.dpapi")
    except (OSError, ValueError):
        raise ProviderError("SAVED_OPENAI_KEY_UNAVAILABLE") from None


def connection():
    proxy = getproxies().get("https")
    context = ssl.create_default_context()
    if not proxy:
        return http.client.HTTPSConnection(HOST, 443, timeout=180, context=context)
    try:
        url = urlsplit(proxy)
        if (url.scheme != "http" or url.hostname not in {"127.0.0.1", "localhost"} or
                url.port is None or url.port < 1 or url.username is not None or url.password is not None or
                url.path not in {"", "/"} or url.query or url.fragment):
            raise ValueError
    except ValueError:
        raise ProviderError("OPENAI_PROXY_UNSUPPORTED") from None
    conn = http.client.HTTPSConnection("127.0.0.1", url.port, timeout=180, context=context)
    conn.set_tunnel(HOST, 443)
    return conn


def _exchange(method, path, body, get_key, connect, meter=None, *, authorize=None, sent=None, timeout=None):
    key = get_key()
    conn = connect()
    try:
        if timeout is not None:
            conn.timeout = timeout
        if authorize is not None:
            authorize()
        conn.request(method, path, body=body, headers={"Authorization": "Bearer " + key,
                                                     "Content-Type": "application/json"})
        if sent is not None:
            sent()
        if meter is not None:
            meter["sent"] = len(body or b"")
        res = conn.getresponse()
        if res.status != 200:
            if method == "POST" and res.status in (400, 413, 422):
                raw = res.read(8192)
                if meter is not None:
                    meter["received"] = len(raw)
                try:
                    code = json.loads(raw)["error"]["code"]
                except (ValueError, TypeError, KeyError):
                    code = None
                if code in ("context_length_exceeded", "context_window_exceeded"):
                    raise ProviderError("CONTEXT_WINDOW_EXCEEDED")
            raise ProviderError(f"OPENAI_HTTP_{res.status}")
        raw = res.read(gateway.MAX_WIRE + 1)
        if meter is not None:
            meter["received"] = len(raw)
        if len(raw) > gateway.MAX_WIRE:
            raise ProviderError("MODEL_RESPONSE_TOO_LARGE")
        return json.loads(raw)
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ProviderError("OPENAI_RESPONSE_INVALID") from None
    except (OSError, http.client.HTTPException):
        raise ProviderError("OPENAI_CONNECTION_FAILED") from None
    finally:
        conn.close()


def response_request(fields):
    messages, visuals = [], {}
    index = 0
    for message in fields["messages"]:
        content = message.get("content")
        if isinstance(content, list):
            if message["role"] != "user" or not content or message.get("tool_calls"):
                raise ValueError
            parts = []
            for part in content:
                if part["type"] == "text" and isinstance(part["text"], str):
                    parts.append({"type": "input_text", "text": part["text"]})
                elif part["type"] == "image_url":
                    url = part["image_url"]["url"]
                    if not re.fullmatch(r"data:image/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}", url):
                        raise ValueError
                    parts.append({"type": "input_image", "image_url": url, "detail": "auto"})
                else:
                    raise ValueError
            visuals[index] = parts
            message = {**message, "content": "Image attachment"}
        index += int(message["role"] == "tool" or bool(message.get("content")))
        if message["role"] != "tool":
            index += len(message.get("tool_calls", []))
        messages.append(message)
    request = gateway.to_responses({**fields, "messages": messages, "model": gateway.MODEL, "tools": []})
    for index, parts in visuals.items():
        request["input"][index]["content"] = parts
    return request


def catalog_options(row):
    settings = {}
    outputs = [row.get(name) for name in ("max_output_tokens", "max_completion_tokens")]
    limits = [size for size in outputs if type(size) is int and 0 < size <= 10_000_000]
    if limits:
        settings["maxOutput"] = min(limits)
    pricing = row.get("pricing")
    if not isinstance(pricing, dict) or pricing.get("currency") != "USD":
        return settings
    unit = pricing.get("unit")
    if unit not in ("per_token", "per_million_tokens"):
        return settings
    factor = 1_000_000 if unit == "per_token" else 1
    fields = {"input": "input", "cached_input": "cache", "output": "output",
              "cache_write_30m": "cacheWrite30m", "cache_write_12h": "cacheWrite12h"}
    for source, target in fields.items():
        rate = pricing.get(source)
        if type(rate) in (float, int) and 0 <= rate <= 10_000 / factor and math.isfinite(rate):
            settings[target] = rate * factor
    return settings


def dispatch(command, *, get_key=saved_key, connect=connection, meter=None, authorize=None, reserve=None, sent=None):
    if command == {"operation": "list"}:
        value = _exchange("GET", "/v1/models", None, get_key, connect, meter)
        if (not isinstance(value, dict) or not isinstance(value.get("data"), list) or
                not all(isinstance(row, dict) and isinstance(row.get("id"), str) for row in value["data"])):
            raise ProviderError("OPENAI_CATALOG_INVALID")
        ids = []
        context_windows = {}
        model_options = {}
        canonical_options = {}
        for row in value["data"]:
            model = row["id"]
            if not RESPONSES_MODEL.fullmatch(model):
                continue
            ids.append(model)
            advertised = [row.get(name) for name in ("context_window", "context_length", "max_context_length")]
            capacities = [size for size in advertised if type(size) is int and 0 < size <= 10_000_000]
            if capacities:
                context_windows[model] = min(min(capacities), context_windows.get(model, 10_000_000))
            options = catalog_options(row)
            # Conflicting duplicate rows do not establish a usable tariff or output limit.
            canonical_options.setdefault(model, options)
            if options and options == canonical_options[model]:
                model_options[model] = options
            else:
                model_options.pop(model, None)
                if options != canonical_options[model]:
                    canonical_options[model] = None
        return {"ids": ids, **({"contextWindows": context_windows} if context_windows else {}),
                **({"modelOptions": model_options} if model_options else {})}
    try:
        if set(command) != {"operation", "chat"} or command["operation"] != "chat":
            raise ValueError
        chat = command["chat"]
        selected = chat["model"]
        if not RESPONSES_MODEL.fullmatch(selected):
            raise ValueError
        # The archived experiment pins Luna inside its format converters. Adapt
        # that internal argument only. The wire carries the actual selected ID.
        # The desktop supplies the declarations registered in the selected DSH session.
        fields = dict(chat)
        effort = fields.pop("reasoning_effort", None)
        if effort is not None and effort not in ("none", "minimal", "low", "medium", "high", "xhigh", "max"):
            raise ValueError
        request = response_request(fields)
        for tool in chat.get("tools", []):
            fn = tool["function"]
            if (tool["type"] != "function" or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", fn["name"])
                    or not isinstance(fn["parameters"], dict) or not isinstance(fn["description"], str)):
                raise ValueError
            request["tools"].append({"type": "function", "name": fn["name"], "description": fn["description"],
                                     "parameters": fn["parameters"], "strict": False})
        request["model"] = selected
        if effort is not None:
            request["reasoning"] = {"effort": effort}
        elif selected != gateway.MODEL:
            del request["reasoning"]
        body = gateway.encode(request)
        if len(body) > DESKTOP_REQUEST_BYTES:
            raise ValueError
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ProviderError("OPENAI_REQUEST_INVALID") from None
    key = get_key()
    def request_key():
        return key
    if authorize is None:
        value = _exchange("POST", "/v1/responses", body, request_key, connect, meter)
    else:
        has_image = any(isinstance(item.get("content"), list) and
                        any(block.get("type") == "input_image" for block in item["content"])
                        for item in request["input"])
        try:
            counted = _exchange("POST", "/v1/responses/input_tokens",
                                gateway.encode({k: request[k] for k in ("model", "input", "tools")}), request_key, connect,
                                timeout=12)
        except ProviderError as error:
            if str(error) not in {"OPENAI_HTTP_400", "OPENAI_HTTP_401", "OPENAI_HTTP_403", "OPENAI_HTTP_404",
                                  "OPENAI_HTTP_405", "OPENAI_HTTP_500", "OPENAI_HTTP_501", "OPENAI_HTTP_502",
                                  "OPENAI_HTTP_503", "OPENAI_HTTP_504", "OPENAI_CONNECTION_FAILED"}:
                raise
            counted = {}
        n = counted.get("input_tokens") if isinstance(counted, dict) else None
        source = "provider"
        if type(n) is not int or n < 1:
            n, source = len(body), "utf8-bound"
        sha = lambda raw: hashlib.sha256(raw).hexdigest()
        projection = dict(provider="https://api.openai.com/v1/responses", model=selected,
                          effort=request.get("reasoning", {}).get("effort"), bytes=len(body), sha256=sha(body),
                          toolsSha256=sha(gateway.encode(request["tools"])), messagesSha256=sha(gateway.encode(request["input"])),
                          output=request["max_output_tokens"], input=n, countSource=source)
        if has_image:
            projection["mediaInput"] = True
        if reserve is not None:
            reserve(projection)
        def permit():
            if authorize(projection) != sha(body):
                raise ProviderError("WIRE_MISMATCH")
        value = _exchange("POST", "/v1/responses", body, request_key, connect, meter, authorize=permit, sent=sent)
    try:
        if value["model"] != selected:
            raise ProviderError("OPENAI_RESPONSE_MODEL_MISMATCH")
        usage = value.get("usage") or {}
        total, output = usage.get("input_tokens"), usage.get("output_tokens")
        cached = (usage.get("input_tokens_details") or {}).get("cached_tokens")
        if (any(n is not None and (type(n) is not int or n < 0) for n in (total, output, cached))
                or cached is not None and total is not None and cached > total
                or output is not None and output > chat["max_tokens"]):
            raise ProviderError("OPENAI_USAGE_INVALID")
        upstream = {**value, "model": gateway.MODEL,
                    "usage": {"input_tokens": total, "output_tokens": output}}
        if value.get("status") == "incomplete":
            # A partial function argument must not become an executable tool call.
            upstream["output"] = [item for item in value.get("output", []) if item.get("type") == "message"]
        converted = gateway.to_chat(upstream)
        if value.get("status") == "incomplete":
            reason = (value.get("incomplete_details") or {}).get("reason")
            if reason != "max_output_tokens" and not (reason is None and output == chat["max_tokens"]):
                converted["choices"][0]["finish_reason"] = "incomplete"
        converted["usage"] = {k: v for k, v in (("prompt_tokens", total), ("completion_tokens", output)) if v is not None}
        for source, target in (("input_tokens_details", "prompt_tokens_details"), ("output_tokens_details", "completion_tokens_details")):
            if isinstance(usage.get(source), dict):
                converted["usage"][target] = usage[source]
        if not converted["usage"]:
            del converted["usage"]
        echoed_effort = (value.get("reasoning") or {}).get("effort")
        if effort and echoed_effort and echoed_effort != effort:
            raise ProviderError("OPENAI_REASONING_MISMATCH")
        if echoed_effort:
            converted["reasoning"] = {"effort": echoed_effort}
        # Responses output_text concatenates the provider's text fragments verbatim.
        texts = [block["text"] for item in value["output"] if item["type"] == "message"
                 for block in item["content"] if block["type"] == "output_text"]
        if len(texts) > 1:
            converted["choices"][0]["message"]["content"] = "".join(texts)
        return {**converted, "model": selected}
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ProviderError("OPENAI_RESPONSE_INVALID") from None


def main(run=None):
    meter = {}
    try:
        raw = sys.stdin.buffer.readline(DESKTOP_REQUEST_BYTES + 2)
        if len(raw) > DESKTOP_REQUEST_BYTES + 1 or not raw.endswith(b"\n"):
            raise ProviderError("OPENAI_REQUEST_INVALID")
        # The parent holds stdin open for this one request. EOF also cancels an
        # orphaned interpreter behind the Windows venv executable.
        def parent_closed():
            try:
                os.read(sys.stdin.fileno(), 1)
            finally:
                os._exit(1)

        command = json.loads(raw)
        watch = threading.Thread(target=parent_closed, daemon=True)
        admission = command.pop("admission", None)
        if admission in ("h2", "h2-peer") and run is None:
            permit = {}
            def notify(message):
                sys.stdout.buffer.write(gateway.encode(message) + b"\n")
                sys.stdout.buffer.flush()
            def grant(message, digest):
                notify(message)
                line = sys.stdin.buffer.readline(512)
                if not line.endswith(b"\n") or len(line) >= 512:
                    raise ProviderError("GENERATION_NOT_AUTHORIZED")
                reply = json.loads(line)
                if not re.fullmatch(r"[0-9a-f-]{36}", str(reply.get("attemptId", ""))):
                    raise ProviderError("GENERATION_NOT_AUTHORIZED")
                if reply.get("sha256") != digest:
                    raise ProviderError("WIRE_MISMATCH")
                return reply
            def reserve(projection):
                permit.update(grant({"permitRequested": projection}, projection["sha256"]))
            def authorize(projection):
                if admission == "h2-peer":
                    reply = grant({"dispatchReady": permit["attemptId"], "sha256": projection["sha256"]}, projection["sha256"])
                    if reply != permit:
                        raise ProviderError("GENERATION_NOT_AUTHORIZED")
                else:
                    reserve(projection)
                watch.start()
                return permit["sha256"]
            def sent():
                notify({"requestSent": permit["attemptId"], "sha256": permit["sha256"]})
            peer = admission == "h2-peer"
            envelope = {"result": dispatch(command, meter=meter, authorize=authorize,
                                           reserve=reserve if peer else None, sent=sent if peer else None)}
        else:
            watch.start()
            envelope = {"result": run(command) if run else dispatch(command, meter=meter)}
    except ProviderError as error:
        envelope = {"error": str(error)}
    except Exception:
        envelope = {"error": "OPENAI_WORKER_FAILED"}
    if "sent" in meter and "received" in meter:
        envelope["wire"] = meter
    sys.stdout.buffer.write(gateway.encode(envelope))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
