"""Drive the public Hippocampus Harness launcher against a private local wire fixture."""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from select import select
import socket
import subprocess
import sys
from threading import Event, Thread
import time

HERE = Path(__file__).resolve().parent


def save(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


class Wire(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            assert self.path == "/v1/chat/completions" and not self.headers.get("Authorization")
            size = int(self.headers["Content-Length"])
            assert 0 < size < 1_000_000
            request = json.loads(self.rfile.read(size))
            response = self.answer(request)
            if response is None:
                return
            encoded = json.dumps(response).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)
        except Exception as exc:
            self.server.errors.append(repr(exc))
            self.send_error(422, "Local fixture mismatch")

    def answer(self, request):
        assert request["model"] == "hpc-wire-fixture" and request["stream"] is False
        assert {row["function"]["name"] for row in request["tools"]} == {"candidate_read", "candidate_write", "finish"}
        messages = request["messages"]
        capsule = next(message["content"] for message in reversed(messages)
                       if message["role"] == "user" and message["content"].startswith("[HPC_CAPSULE:"))
        marker = capsule.splitlines()[0]
        task = re.search(r"^HPC_TASK:(.+)$", capsule, re.M)[1]
        task_id = re.search(r"^Task ID: (.+)$", capsule, re.M)[1]
        index = self.server.counts[marker]
        self.server.counts[marker] += 1
        if index == 0:
            self.server.attempts[task] += 1
        generation = self.server.attempts[task]
        transport_id = f"hpc-{task}-{generation}-{index}"
        audit = {"task": task, "attemptNumber": generation, "id": transport_id,
                 "roles": [message["role"] for message in messages],
                 "priorCapsules": sum(message["role"] == "user" and message["content"].startswith("[HPC_CAPSULE:")
                                      for message in messages) - 1}
        self.server.requests.append(audit)
        outputs = [message["content"] for message in messages if message["role"] == "tool"]

        def call(name, slot, **kwargs):
            return {"id": transport_id + "-" + str(slot), "type": "function",
                    "function": {"name": name, "arguments": json.dumps({"taskId": task_id, **kwargs})}}

        if task == "revise" and generation == 1:
            assert index == 0 and audit["priorCapsules"] == 1
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "128")
            self.end_headers()
            self.wfile.write(b"{")
            self.wfile.flush()
            self.server.waiting.set()
            ready, _, _ = select([self.connection], [], [], 20)
            assert ready, "Provider connection stayed open without a finished response"
            try:
                packet = self.connection.recv(1, socket.MSG_PEEK)
            except ConnectionResetError:
                packet = b""
            assert not packet, "Unexpected bytes after the incomplete response"
            self.server.cancelled_at = time.monotonic()
            self.server.disconnected.set()
            return None
        elif index == 0:
            calls = [call("candidate_read", 0, path="src/state.txt")]
            if task == "seed":
                calls += [call("candidate_write", 1, path="guide.txt", content="forbidden"),
                          call("candidate_read", 2, path="../control.json")]
        elif index == 1:
            desired = {"seed": "zero\n", "revise": "one\n", "finish": "two\n"}[task]
            assert any(json.loads(value).get("content") == desired
                       for value in outputs if value.startswith('{"path":"src/state.txt"'))
            if task == "seed":
                assert sum("PATH_NOT_AUTHORIZED" in value for value in outputs) == 2
                calls = [call("candidate_write", 0, path="src/state.txt", content="one\n"),
                         call("candidate_write", 1, path="notes/created.txt", content="created in first task\n")]
            elif task == "revise":
                calls = [call("candidate_write", 0, path="src/state.txt", content="two\n"),
                         call("candidate_write", 1, path="notes/created.txt", content="outside this task")]
            else:
                calls = [call("candidate_write", 0, path="src/state.txt", content="three\n")]
        else:
            assert index == 2 and any("Candidate updated." in value for value in outputs)
            if task == "revise":
                assert any("PATH_NOT_AUTHORIZED" in value for value in outputs)
            calls = [call("finish", 0)]
        audit["tools"] = [item["function"]["name"] for item in calls]
        prompt = 14000 if task == "revise" and generation == 2 else 900
        return {"id": transport_id, "model": request["model"], "choices": [{"index": 0, "finish_reason": "tool_calls",
                 "message": {"role": "assistant", "content": None, "tool_calls": calls}}],
                 "usage": {"prompt_tokens": prompt, "completion_tokens": 32,
                           "prompt_tokens_details": {"cached_tokens": 128}}}


def setup(root, runtime, port):
    project = root / "project"
    revision = subprocess.check_output(["git", "-C", str(runtime), "rev-parse", "HEAD"], text=True).strip()
    subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout", "--revision=" + revision,
                    str(runtime), str(project)], check=True)
    (project / "src").mkdir()
    (project / "src/state.txt").write_bytes(b"zero\n")
    (project / "guide.txt").write_bytes(b"Read-only input.\n")
    tasks = []
    for (key, answer, note) in (("seed", "one\n", True), ("revise", "two\n", False), ("finish", "three\n", False)):
        check = f"verify-{key}.py"
        source = ("from pathlib import Path\n"
            f"assert Path('src/state.txt').read_bytes() == {answer.encode()!r}\n"
            "assert Path('notes/created.txt').read_bytes() == b'created in first task\\n'\n"
            "assert Path('guide.txt').read_bytes() == b'Read-only input.\\n'\n")
        if key == "finish":
            ready, release = root / "verifier-ready", root / "verifier-release"
            source += ("import time\n"
                       f"Path({str(ready)!r}).touch()\n"
                       "deadline = time.monotonic() + 20\n"
                       f"while not Path({str(release)!r}).exists():\n"
                       "    assert time.monotonic() < deadline\n"
                       "    time.sleep(0.05)\n")
        (project / check).write_text(source, encoding="utf-8")
        tasks.append({"key": key, "task": {"task_id": "unbound", "goal": f"Write {answer.strip()} to src/state.txt.",
                      "acceptance_criteria": ["The independent check must pass."], "scope": "hpc-product",
                      "environment": {"os": sys.platform}, "context_artifacts": ["src/state.txt", "guide.txt"]},
                      "checks": [[sys._base_executable, "-I", "-B", "@check/" + check]],
                      "allowed_changes": ["src/state.txt", "notes/created.txt"] if note else ["src/state.txt"],
                      "verification_files": [check]})
    control = root / "control.json"
    save(control, {"schema": "hippocampus-harness/v2", "python": sys._base_executable, "runtime": str(runtime),
        "provider": {"kind": "loopback-chat", "origin": f"http://127.0.0.1:{port}", "model": "hpc-wire-fixture", "timeoutSeconds": 35},
        "window": {"policy": "budget", "capacity": 32000, "soft": 18000, "nextUpper": 5000,
                   "reserve": 1200, "freshOverhead": 512, "compactionRatio": 0.8, "maxRequests": 8},
        "spec": {"schema": "hippocampus-harness-run/v1", "name": "Three task end-to-end",
                 "project_root": str(project), "input_paths": ["src/state.txt", "guide.txt"], "tasks": tasks,
                 "policy": {"backend": "local", "max_attempts_per_task": 2, "worker_timeout_seconds": 45}}})
    return project, control


def decode(root, name, stdout, stderr, code, expected):
    (root / (name + ".out")).write_bytes(stdout)
    (root / (name + ".err")).write_bytes(stderr)
    assert code == expected, f"{name}: expected {expected}, observed {code}; see {root}"
    reports = [json.loads(line) for line in stdout.decode("utf-8").splitlines() if line.startswith("{")]
    return reports[-1] if reports else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--node", required=True)
    args = parser.parse_args()
    root = args.output.resolve()
    root.mkdir()
    with ThreadingHTTPServer(("127.0.0.1", 0), Wire) as server:
        server.waiting, server.disconnected = Event(), Event()
        server.counts, server.attempts = Counter(), Counter()
        server.errors, server.requests = [], []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            project, control = setup(root, args.runtime.resolve(strict=True), server.server_port)
            home = root / "state"
            entry = [sys.executable, "-I", "-B", str(HERE / "hippocampus_harness.py"), "--node", args.node, "--home", str(home)]
            env = {**os.environ, "DEEPSEEK_API_KEY": "forbidden-test-sentinel"}

            def command(name, action, *identity, path=control):
                argv = [*entry, action, str(path), *identity]
                save(root / (name + ".command.json"), argv)
                return argv

            def invoke(name, action, *identity, path=control, expected=0):
                result = subprocess.run(command(name, action, *identity, path=path), env=env, timeout=45, capture_output=True)
                return decode(root, name, result.stdout, result.stderr, result.returncode, expected)

            proof = invoke("doctor", "doctor")
            assert proof["status"] == "ready" and not proof["providerConnected"] and not home.exists()
            rejected = root / "external.json"
            outside = json.loads(control.read_text(encoding="utf-8"))
            outside["provider"]["origin"] = "http://example.invalid:9876"
            save(rejected, outside)
            invoke("reject-external", "prepare", path=rejected, expected=2)
            assert not home.exists() and not server.requests

            prepared = invoke("prepare", "prepare")
            run_id = prepared["runId"]
            assert prepared["status"] == "prepared" and not server.requests
            with subprocess.Popen(command("run", "run", run_id), stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env) as live:
                assert server.waiting.wait(22), "Second task did not start on the local wire"
                current = invoke("status-active", "status", run_id)
                assert current["tasks"][0]["receipt"] and not current["tasks"][1]["receipt"]
                assert live.poll() is None and not server.disconnected.is_set()
                stop_at = time.monotonic()
                stopped = invoke("stop", "stop", run_id)
                assert stopped["stopRequested"]
                assert server.disconnected.wait(5), "Stop must close the provider socket without a terminal response"
                cancel_ms = round((server.cancelled_at - stop_at) * 1000)
                assert 0 <= cancel_ms < 8000, f"Stop was too slow: {cancel_ms} ms"
                stdout, stderr = live.communicate(timeout=10)
            paused = decode(root, "run", stdout, stderr, live.returncode, 3)
            assert paused["reason"] == "OPERATOR_STOP" and paused["tasks"][2]["attempts"] == 0
            assert paused["head"] == paused["tasks"][0]["receipt"]["artifact_snapshot_ref"]
            assert not paused["tasks"][1]["receipt"] and not paused["tasks"][1]["dsh_candidate_sealed"]
            cancelled = paused["tasks"][1]["dsh_blocked"][0]["requestAudit"]["requests"]
            assert len(cancelled) == 1 and cancelled[0]["outcome"] == "aborted"
            calls_before = len(server.requests)
            with subprocess.Popen(command("resume-to-verifier", "resume", run_id),
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env) as live:
                try:
                    deadline = time.monotonic() + 18
                    while not (root / "verifier-ready").exists() and live.poll() is None and time.monotonic() < deadline:
                        time.sleep(0.05)
                    assert (root / "verifier-ready").exists(), "Independent verifier did not start"
                    current = invoke("status-verifying", "status", run_id)
                    assert current["tasks"][2]["state"] == "verifying" and not current["tasks"][2]["receipt"]
                    assert len(current["tasks"][2]["dsh_closed_turn"]) == 1
                    assert invoke("stop-verifier", "stop", run_id)["stopRequested"]
                finally:
                    (root / "verifier-release").touch()
                stdout, stderr = live.communicate(timeout=10)
            stopped = decode(root, "resume-to-verifier", stdout, stderr, live.returncode, 3)
            assert stopped["reason"] == "OPERATOR_STOP"
            assert stopped["tasks"][2]["state"] == "verified" and not stopped["tasks"][2]["receipt"]
            assert stopped["head"] == stopped["tasks"][1]["receipt"]["artifact_snapshot_ref"]
            calls_before_recovery = len(server.requests)
            final = invoke("resume", "resume", run_id)
            assert final["status"] == "completed" and final["paidCalls"] is None
            assert final["tasks"][0]["receipt"] == paused["tasks"][0]["receipt"] and final["tasks"][1]["attempts"] == 2
            count_after = len(server.requests)
            assert count_after == calls_before_recovery > calls_before
            assert final["tasks"][2]["attempts"] == 1 and invoke("report", "report", run_id) == final
            assert invoke("resume-idempotent", "resume", run_id) == final and len(server.requests) == count_after
            first, second, third = [item["dsh_closed_turn"][0] for item in final["tasks"]]
            assert second["window"]["reason"] == "resume_from_accepted" and third["window"]["reason"] == "budget_rotation"
            assert len({first["sessionId"], second["sessionId"], third["sessionId"]}) == 3
            for evidence in (first, second, third):
                assert evidence["flushConfirmed"] and not evidence["openTools"]
                assert not evidence["request_audit"]["first"]["priorToolOrAssistant"]
            assert final["headFiles"]["src/state.txt"]["sha256"] == hashlib.sha256(b"three\n").hexdigest()
            artifact = root / "export"
            exported = invoke("export", "export", run_id, str(artifact))
            assert exported["changes"] == 2 and len(server.requests) == count_after
            assert (artifact / "accepted/src/state.txt").read_bytes() == b"three\n"
            assert (artifact / "accepted/notes/created.txt").read_bytes() == b"created in first task\n"
            assert (project / "src/state.txt").read_bytes() == b"zero\n" and not (project / "notes").exists()
            assert not server.errors, server.errors
            save(root / "report.json", final)
            save(root / "summary.json", {"status": "OFFLINE_PASS", "tasks": 3, "receipts": 3, "paidCalls": 0,
                "localRequests": count_after, "stopToSocketClosedMs": cancel_ms,
                "checks": ["external route refused", "read/write scope", "in-flight socket cancelled",
                "stop during verification blocks receipt", "explicit resume", "cold request isolation",
                "receipt idempotence", "export without changing source"],
                "run": run_id, "doctor": proof})
            print(json.dumps({"status": "OFFLINE_PASS", "tasks": 3, "localRequests": count_after, "run": run_id}), flush=True)
        finally:
            save(root / "wire.json", {"requests": server.requests, "errors": server.errors})
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
