"""Exercise the dsh profile in disposable Git projects, with no provider credentials."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
DSH = HERE.parents[3]
PIN = "2e39e70496aa02986ca6a820c5d497e816b69d7e"
CASES = {
    "fresh": ("fresh", "normal"),
    "budget-reuse": ("budget", "normal"),
    "budget-rotate": ("budget", "rotate"),
    "native": ("native", "normal"),
    "queued-parallel": ("budget", "queued"),
    "ordinary": ("fresh", "ordinary"),
    "bad-finish": ("fresh", "bad-finish"),
    "bad-flush": ("fresh", "bad-flush"),
    "bad-ack": ("fresh", "mismatch"),
    "bad-grade": ("fresh", "normal"),
    "interrupted": ("budget", "interrupt"),
    "hard-cap": ("budget", "hard-cap"),
    "finish-cap": ("budget", "finish-cap"),
    "finish-equal": ("budget", "finish-equal"),
    "native-compaction": ("native", "compact"),
    "budget-compaction": ("budget", "compact"),
}


def save(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8")


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def invoke(node, cwd, home, control, folder, name, *args, ratio="0.8", expected=0):
    env = {key: value for key, value in os.environ.items() if key.upper() in
           {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "TEMP", "TMP", "PROGRAMFILES",
            "PROGRAMDATA", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA"}}
    policy = json.loads(control.read_bytes())["window"]["policy"]
    env.update(DSH_HOME=str(home), DSH_TELEMETRY_DISABLED="1", HPC_OFFLINE_COMPACTION_RATIO=ratio, PYTHONUTF8="1",
               HPC_WINDOW_POLICY=policy,
               TSX_TSCONFIG_PATH=str(DSH / "tsconfig.json"))
    loader = (DSH / "node_modules/tsx/dist/esm/index.mjs").resolve(strict=True).as_uri()
    command = [node, "--import", loader, str(DSH / "apps/cli/src/bin.ts"), "--profile", "hippocampus",
               "--patch", str(HERE / "profile.patch.yml"), "--patch", str(HERE / "fixture.patch.yml"), *args]
    save(folder / (name + ".command.json"), {"argv": command, "cwd": str(cwd), "DSH_HOME": str(home),
                                             "HPC_WINDOW_POLICY": policy, "HPC_OFFLINE_COMPACTION_RATIO": ratio,
                                             "TSX_TSCONFIG_PATH": env["TSX_TSCONFIG_PATH"]})
    result = subprocess.run(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=90)
    (folder / (name + ".out")).write_bytes(result.stdout)
    (folder / (name + ".err")).write_bytes(result.stderr)
    assert result.returncode == expected, f"{name}: exit {result.returncode}, expected {expected}; see {folder}"
    if name == "composition":
        tree = result.stdout.decode("utf-8")
        assert "hippocampus" in tree and "session-persistence-jsonl" in tree
        assert not any(forbidden in tree for forbidden in ("session-log-deepseek", "llm-deepseek", "telemetry",
                                                           "tool-bash", "tool-pwsh", "mcp", "subprocess"))
        return None
    if expected == 79:
        return None
    objects = [json.loads(line) for line in result.stdout.decode("utf-8").splitlines() if line.startswith("{")]
    assert objects and isinstance(objects[-1], dict), f"{name}: no report at {folder}"
    return objects[-1]


def setup(folder, runtime, node, case):
    policy, scenario = CASES[case]
    project = folder / "project"
    subprocess.run(["git", "clone", "--quiet", "--shared", "--no-checkout", "--revision=" + git(runtime, "rev-parse", "HEAD"),
                    str(runtime), str(project)], check=True)
    (project / "counter.txt").write_bytes(b"0\n")
    home = folder / "dsh-home"
    profile = home / "profiles" / "hippocampus"
    profile.mkdir(parents=True)
    save(profile / "package.json", {"name": "hippocampus-fixture-profile", "private": True,
                                     "dsh": {"profile": {"bundles": []}}})
    (profile / "cordis.patch.yml").write_text("[]\n", encoding="utf-8")
    tasks = []
    for expected in (1, 2):
        check = f"grade-{expected}.py"
        wanted = ("99" if case == "bad-grade" else str(expected)) + "\n"
        (project / check).write_text(f"from pathlib import Path\nassert Path('counter.txt').read_bytes() == {wanted.encode()!r}\n",
                                     encoding="utf-8")
        tasks.append({"key": f"step-{expected}", "task": {"task_id": "unbound", "goal": "Increment the accepted counter by one.",
                       "acceptance_criteria": ("Store only the incremented integer and a newline.",),
                       "scope": "dsh-keyless", "environment": {"platform": sys.platform}, "context_artifacts": ["counter.txt"]},
                      "checks": [[sys._base_executable, "-I", "-B", "@check/" + check]],
                      "allowed_changes": ["counter.txt"], "verification_files": [check]})
    control = folder / "control.json"
    ratio = "0.015" if scenario == "compact" else "0.97" if scenario == "hard-cap" else "0.8"
    save(control, {"schema": "hippocampus-harness/v2", "python": sys._base_executable, "runtime": str(runtime),
                   "provider": {"kind": "fixture"}, "scenario": scenario,
                   "window": {"policy": policy, "capacity": 32000,
                              "soft": 30000 if case == "budget-compaction" else 12000, "nextUpper": 6500,
                              "freshOverhead": 512, "reserve": 1000, "compactionRatio": float(ratio)},
                   "spec": {"schema": "hippocampus-harness-run/v1", "name": "DSH offline " + case,
                            "project_root": str(project), "input_paths": ["counter.txt"],
                            "tasks": tasks, "policy": {"backend": "local", "max_attempts_per_task": 2}}})
    return (node, project, home, control, folder), ratio


def publish_assertions(report, case):
    assert report["status"] == "completed", report["reason"]
    first, second = report["tasks"]
    for task in (first, second):
        assert task["state"] == "committed" and task["receipt"]
        assert len(task["dsh_candidate_sealed"]) == len(task["dsh_closed_turn"]) == 1
        seal, proof = task["dsh_candidate_sealed"][0], task["dsh_closed_turn"][0]
        assert seal["callId"] == proof["finishCallId"] and seal["candidateSha256"] == proof["candidateSha256"]
        assert seal["snapshotRef"] == proof["snapshotRef"] == task["receipt"]["artifact_snapshot_ref"]
        assert proof["flushConfirmed"] and not proof["openTools"] and proof["finishResultSeq"] < proof["closedSeq"]
        assert proof["request_audit"]["first"]["capsule"]
    first_proof, second_proof = first["dsh_closed_turn"][0], second["dsh_closed_turn"][0]
    assert second_proof["request_audit"]["first"]["baseSha256"] == first_proof["candidateSha256"]
    same = case in {"budget-reuse", "native", "queued-parallel", "native-compaction", "budget-compaction"}
    assert (first_proof["sessionId"] == second_proof["sessionId"]) == same
    assert second_proof["window"]["reuse"] is same
    if not same:
        first_request = second_proof["request_audit"]["first"]
        assert not any(first_request[key] for key in ("priorTask", "priorToolOrAssistant", "priorProviderReplayOrLog"))
        assert second_proof["request_audit"]["firstProvider"]["purpose"] == "conversation"
    if case == "budget-rotate":
        assert second_proof["window"]["reason"] == "budget_rotation"
    if case == "queued-parallel":
        audit = first_proof["request_audit"]
        assert audit["backgroundScratchChanged"] and audit["lateToolDenied"] and audit["duplicateDenied"] == 1
        assert sum(row["afterFinish"] for row in audit["requests"]) >= 1
        assert first_proof["candidateSha256"] == hashlib.sha256(b"1\n").hexdigest()
    elif case != "native-compaction":
        assert all(not observation["afterFinish"] for task in (first_proof, second_proof)
                   for observation in task["request_audit"]["requests"])
    if case == "native-compaction":
        assert first_proof["compactions"] + second_proof["compactions"] > 0
        assert any(request["purpose"] == "compaction" for request in second_proof["request_audit"]["requests"])
    if case == "budget-compaction":
        assert second_proof["window"]["reason"] == "below_budget"
        for proof in (first_proof, second_proof):
            assert proof["compactions"] == 0
            assert [request["purpose"] for request in proof["request_audit"]["requests"]] == ["conversation", "conversation"]
    assert report["headFiles"]["counter.txt"]["sha256"] == hashlib.sha256(b"2\n").hexdigest()


def exercise(folder, runtime, node, case):
    folder.mkdir()
    args, ratio = setup(folder, runtime, node, case)
    invoke(*args, "composition", "--dump-config", ratio=ratio)
    start = invoke(*args, "prepare", "prepare", str(args[3]), ratio=ratio)
    assert start["registration"]["automaticCompaction"] is (CASES[case][0] != "budget")
    run_id = start["runId"]
    commands = (str(args[3]), run_id)
    failures = {"ordinary": "FINISH_MISSING", "bad-finish": "FINISH_MISSING", "bad-flush": "FIXTURE_FLUSH_FAILED",
                "bad-ack": "FINISH_ACK_MISMATCH", "bad-grade": "INDEPENDENT_CHECK_FAIL",
                "hard-cap": "WINDOW_HARD_LIMIT", "finish-cap": "WINDOW_HARD_LIMIT", "finish-equal": "WINDOW_HARD_LIMIT"}
    result = invoke(*args, "run", "run", *commands, ratio=ratio, expected=79 if case == "interrupted" else 3 if case in failures else 0)
    if case == "interrupted":
        fault = invoke(*args, "interrupted", "report", *commands, ratio=ratio)
        accepted, trailing = fault["tasks"]
        assert accepted["receipt"] and trailing["receipt"] is None and len(trailing["dsh_candidate_sealed"]) == 1
        assert not trailing["dsh_closed_turn"] and fault["head"] == accepted["receipt"]["artifact_snapshot_ref"]
        result = invoke(*args, "resume", "resume", *commands, ratio=ratio)
        assert result["tasks"][0]["receipt"] == accepted["receipt"] and result["tasks"][1]["attempts"] == 2
        replay = invoke(*args, "resume-again", "resume", *commands, ratio=ratio)
        assert replay["tasks"] == result["tasks"]
    persisted = invoke(*args, "report", "report", *commands, ratio=ratio)
    assert persisted == result and persisted["paidCalls"] == 0
    if case in failures:
        assert persisted["status"] == "paused" and persisted["reason"] == failures[case], persisted["reason"]
        first, second = persisted["tasks"]
        assert not first["receipt"] and not second["receipt"]
        assert second["attempts"] == 0 and persisted["head"] == start["head"]
        if case in {"finish-cap", "finish-equal"}:
            assert not first["dsh_candidate_sealed"] and not first["dsh_closed_turn"]
            audit = first["dsh_blocked"][0]["requestAudit"]
            assert len(audit["requests"]) == 2
            assert audit["occupied"] == (33016 if case == "finish-cap" else 32000)
    else:
        publish_assertions(persisted, case)
    assert (args[1] / "counter.txt").read_bytes() == b"0\n"
    save(folder / "report.json", persisted)
    return {"case": case, "runId": run_id, "status": persisted["status"], "reason": persisted["reason"],
            "receipts": sum(bool(row["receipt"]) for row in persisted["tasks"]),
            "automaticCompaction": persisted["registration"]["automaticCompaction"], "report": str(folder / "report.json")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--node", required=True)
    parser.add_argument("--case", choices=CASES, action="append")
    options = parser.parse_args()
    runtime = options.runtime.resolve(strict=True)
    assert git(DSH, "rev-parse", "HEAD") == PIN
    root = options.output.resolve()
    root.mkdir()
    hashes = {path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in sorted(HERE.iterdir()) if path.is_file()}
    evidence = {"status": "IN_PROGRESS", "dsh": PIN, "runtime": git(runtime, "rev-parse", "HEAD"), "integrationSha256": hashes,
                "lockfileSha256": hashlib.sha256((DSH / "pnpm-lock.yaml").read_bytes()).hexdigest(),
                "python": sys.version.split()[0], "node": subprocess.check_output([options.node, "--version"], text=True).strip(),
                "cases": [], "paidCalls": 0}
    cases = options.case or tuple(CASES)
    for case in cases:
        try:
            evidence["cases"].append(exercise(root / case, runtime, options.node, case))
        except Exception as error:
            evidence.update(status="BLOCKED", blockedCase=case, detail=str(error))
            save(root / "summary.json", evidence)
            raise
        save(root / "summary.json", evidence)
        print(json.dumps(evidence["cases"][-1], ensure_ascii=False), flush=True)
    evidence["status"] = "OFFLINE_PASS" if set(cases) == set(CASES) else "FOCUSED_PASS"
    save(root / "summary.json", evidence)


if __name__ == "__main__":
    main()
