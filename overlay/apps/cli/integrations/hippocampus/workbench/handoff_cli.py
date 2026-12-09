"""Use the authenticated desktop Host to import Markdown, publish a ready event, or read its receipt."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import quote, urlsplit
from uuid import uuid4


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint", required=True, help="Loopback Host URL printed by the desktop launcher")
    parser.add_argument("--workspace", help="Origin workspace ID, defaults to the main workspace")
    commands = parser.add_subparsers(dest="command", required=True)
    ingest = commands.add_parser("import")
    ingest.add_argument("file", type=Path)
    ingest.add_argument("--request", help="Reuse this ID to retry a lost import acknowledgement")
    for name in ("ready", "dispatch", "receipt"):
        action = commands.add_parser(name)
        action.add_argument("origin")
        if name != "receipt":
            action.add_argument("artifact")
            action.add_argument("revision", type=int)
        if name == "dispatch":
            action.add_argument("--model", required=True)
            action.add_argument("--intent", required=True)
            action.add_argument("--target")
            action.add_argument("--effort")
        if name == "receipt":
            action.add_argument("intent")
    args = parser.parse_args()
    endpoint = urlsplit(args.endpoint)
    if (endpoint.scheme != "http" or endpoint.hostname != "127.0.0.1" or not endpoint.port or
            endpoint.username or endpoint.password or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment):
        parser.error("Choose the loopback desktop Host URL")
    token = os.environ.get("HIPPO_DESKTOP_TOKEN", "")
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        parser.error("Provide the token for this Host in HIPPO_DESKTOP_TOKEN")
    prefix = ""

    def post(path, payload, headers):
        connection = http.client.HTTPConnection("127.0.0.1", endpoint.port, timeout=60)
        try:
            connection.request("POST", prefix + path, payload, {"X-Hippo-Token": token, **headers})
            response = connection.getresponse()
            data = json.loads(response.read())
            if response.status != 200:
                raise ValueError(data.get("error", {}).get("message", "Host request failed"))
            return data
        finally:
            connection.close()

    def api(op, **fields):
        return post("/api", json.dumps({"op": op, **fields}, ensure_ascii=False).encode(), {"Content-Type": "application/json"})

    if args.workspace and args.workspace != "legacy":
        allowed = {s["id"]: s["prefix"] for s in api("workspace.list")["spaces"]}
        if args.workspace not in allowed:
            parser.error("Unknown workspace")
        prefix = allowed[args.workspace]
    if args.command == "import":
        with args.file.open("rb") as source:
            before = os.fstat(source.fileno())
            data = source.read(512 * 1024 + 1)
            after = os.fstat(source.fileno())
        if len(data) > 512 * 1024 or len(data) != before.st_size or before.st_mtime_ns != after.st_mtime_ns:
            raise ValueError("Choose a complete Markdown file up to 512 KiB")
        file = post("/api/attachments", data, {"Content-Type": "application/octet-stream", "X-Hippo-Attachment-Name": quote(args.file.name, safe="")})
        saved = api("m2a.save", file=file, sourceName=args.file.name, requestId=args.request or str(uuid4()))
        result = {k: saved[k] for k in ("originId", "artifactId", "revision", "digest", "bytes")}
    elif args.command == "receipt":
        result = api("m2a.export", originId=args.origin, intentId=args.intent)["markdown"]
    else:
        fields = {"originId": args.origin, "artifactId": args.artifact, "revision": args.revision}
        if args.command == "dispatch":
            fields.update(modelId=args.model, intentId=args.intent)
            if args.target is not None:
                fields["target"] = args.target
            if args.effort is not None:
                fields["reasoningEffort"] = args.effort
        result = api("m2a." + args.command, **fields)
    print(result if isinstance(result, str) else json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, http.client.HTTPException) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
