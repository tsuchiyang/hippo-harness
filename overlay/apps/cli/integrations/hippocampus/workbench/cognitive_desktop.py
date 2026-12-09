"""Translate authenticated Desktop observations to the pinned Runtime API."""

from pathlib import Path

from codex_memory.cognitive.cli import dispatch
from codex_memory.cognitive.continuity import Continuity
from codex_memory.cognitive.contracts import CognitiveError, TaskSpec, canonical, digest
from codex_memory.cognitive.knowledge import Knowledge, matching_terms
from cognition_manager import DesktopStore, ReviewStore, ReviewError, manage, fact_candidates, personal


def evidence(store, scope, source, observation, *, exact=None, **metadata):
    body = {"base64": exact} if exact is not None else {"text": canonical(observation)}
    return dispatch(store, "evidence", scope, {
        **body, **metadata, "observation": observation,
        "source_type": "tool_execution", "producer": "hippo-desktop-host",
        "source_ref": source, "occurrence_id": digest([source, observation, metadata]),
    })["ref"]


def operation_evidence(store, scope, row):
    return evidence(store, scope, row["source"], row["observation"], exact=row.get("exact"),
                    operation_id=row["id"], outcome=row["outcome"])


def closeout(store, scope, record):
    task, environment = record["task"], record["environment"]
    task_id, outcome = task["id"], task["outcome"]
    source = f"hippo-host:{task['workspace']}/{task_id}/learning/{record['id']}"
    receipts = [operation_evidence(store, scope, operation) for operation in record["operations"]]
    terminal = evidence(store, scope, source, {**task, "operation_receipts": receipts},
                        task_id=task_id, task_outcome=outcome)
    refs = [terminal, *receipts]
    check_ref = None
    if check := record.get("check"):
        check_ref = evidence(store, scope, check["source"], check["observation"], exact=check.get("exact"),
                             task_id=task_id, check_result="pass", environment_fingerprint=digest(environment))
        refs.append(check_ref)
    applied = {}
    for ref in record["applied"]:
        if check_ref:
            applied[ref] = evidence(store, scope, source + "/application/" + ref,
                                    {"closeout": terminal, "verified_check": check_ref},
                                    task_id=task_id, applied_ref=ref)
    method = record.get("method")
    if method and not matching_terms(method["terms"], " ".join(method["terms"])):
        method = None
    result = {"status": "reviewed"}
    if outcome in {"completed", "failed"}:
        result = dispatch(store, "closeout", scope, {
            "enabled": True, "task_id": task_id, "closeout_id": record["id"], "outcome": outcome,
            "environment": environment, "evidence_refs": list(dict.fromkeys(refs)), "method": method,
            "failure": record.get("failure"), "applied": applied, "check_ref": check_ref,
        })
    elif record.get("failure") and record.get("conflict"):
        with store.transaction():
            subject = "desktop-failure:" + digest([scope, task_id, record["id"]])
            prior = store.events(subject)
            if prior:
                result["failure_ref"] = prior[-1]["payload"]["ref"]
            else:
                failure_ref = dispatch(store, "failure", scope, {**record["failure"], "task_id": task_id,
                    "environment": environment, "evidence_refs": list(dict.fromkeys(refs))})["ref"]
                store.event("desktop_failure_received", subject, {"ref": failure_ref})
                result["failure_ref"] = failure_ref
    if conflict := record.get("conflict"):
        proof = evidence(store, scope, conflict["source"], conflict["observation"], exact=conflict.get("exact"),
                         task_id=task_id, check_result="fail", environment_fingerprint=digest(environment))
        ref = conflict["claim"]
        if not any(row["kind"] == "review_due" and proof in row["payload"]["evidence_refs"] for row in store.events(ref)):
            dispatch(store, "review-due", scope, {"claim": ref, "environment": environment, "stale": True,
                "reason": "Current Host check contradicted an earlier observation", "evidence_refs": [proof]})
    return {**result, "terminal_ref": terminal}


def progress(store, scope, event, authorize):
    spec = event["spec"]
    task_id = spec["task_id"]
    latest = Continuity(Knowledge(store)).latest(task_id, scope)
    previous, prior = latest if latest else (None, None)
    if prior and prior["status"] == "finished":
        return {"status": "FINISHED", "checkpoint_ref": previous}
    state = spec["state"]
    old = prior["spec"]["state"] if prior else {}
    rows = {field: {item["id"]: item for item in old.get(field, ())}
            for field in ("completed", "unknown_operations", "resolved_operations")}
    for item in event["operations"]:
        op_id, outcome = item["id"], item["outcome"]
        if op_id in rows["resolved_operations"]:
            old_receipt = store.get(rows["resolved_operations"][op_id]["evidence_ref"], "evidence")
            if old_receipt["metadata"]["outcome"] != outcome:
                raise CognitiveError("Host changed a settled operation outcome")
            continue
        if outcome == "unknown" and op_id in rows["unknown_operations"]:
            continue
        entry = {"id": op_id, "summary": item["summary"], "evidence_ref": operation_evidence(store, scope, item)}
        if outcome == "unknown":
            rows["unknown_operations"][op_id] = entry
        else:
            rows["unknown_operations"].pop(op_id, None)
            rows["resolved_operations"][op_id] = entry
            if outcome == "confirmed":
                rows["completed"][op_id] = entry
    for field, values in rows.items():
        state[field] = list(values.values())
    state["pinned"] = sorted(ref for ref in set(state.get("pinned", ())) | set(old.get("pinned", ())) if not store.disabled(ref))
    facts = fact_candidates(store, scope, spec["goal"])
    # Historical method revisions carry file paths in the Runtime index. The Host also
    # retained their topic terms. Nomination still requires the Runtime's assessment.
    methods = []
    for item in event.get("methodTopics", ()):
        ref = item["ref"]
        matches = matching_terms(item["terms"], spec["goal"])
        if not any(term not in {"然后", "测试", "运行", "执行", "读取", "使用", "then", "read", "check", "run", "test"} for term in matches):
            continue
        if not authorize(ref, scope):
            continue
        try:
            claim = store.get(ref, "claim")
        except CognitiveError:
            continue
        if claim.get("scope") == scope and claim.get("method") and not any(
                e["kind"] == "superseded" for e in store.events(ref)):
            methods.append(ref)
    if facts or methods:
        spec["optional_refs"] = list(dict.fromkeys([*spec.get("optional_refs", ()), *facts, *methods]))
    finish = event.get("finish")
    status = "active"
    if finish and not rows["unknown_operations"]:
        finish_ref = evidence(store, scope, finish["source"], finish["observation"],
                              task_id=task_id, task_outcome=finish["outcome"])
        status = "finished"
    else:
        finish_ref = None
    spec = TaskSpec.from_dict(spec).to_dict()
    checkpoint = previous
    if prior is None or prior["spec"] != spec or status == "finished":
        checkpoint = dispatch(store, "checkpoint", scope, {"spec": spec, "previous": previous,
            "status": status, "finish_evidence": finish_ref})["ref"]
    if status == "finished" or not event["compile"]:
        return {"status": "FINISHED" if status == "finished" else "SAVED", "checkpoint_ref": checkpoint}
    audience = event["audience"]
    if previous is not None:
        return dispatch(store, "resume", scope, {"task_id": task_id, "environment": spec["environment"],
            "audience": audience}, authorize=authorize)
    result = dispatch(store, "compile", scope, {"spec": spec, "attempt_id": audience["window_id"],
        "generation": audience["generation"], "audience": audience}, authorize=authorize)
    return {**result, "checkpoint_ref": checkpoint}


def handle(event):
    action, scope = event["action"], event["scope"]
    allowed = frozenset(event.get("claims", ()))

    if action in {"cognitive.list","cognitive.detail","cognitive.source","cognitive.assess","cognitive.add","cognitive.revise","cognitive.disable","cognitive.personal"}:
        root = Path(event["home"])
        reading = action == "cognitive.list" or action == "cognitive.personal" and event.get("operation") in {"list","recall"}
        if reading and not (root / ".codex-memory" / "cognitive" / "runtime.sqlite3").is_file():
            return {"records": [], "next": None}
        try:
            with ReviewStore(root) as store:
                return personal(store,event) if action=="cognitive.personal" else manage(store, event)
        except ReviewError as exc:
            return {"problem": str(exc)}
        except CognitiveError:
            return {"problem": "COGNITION_REFUSED"}
    with DesktopStore(Path(event["home"])) as store:
        def authorize(ref, owner):
            if owner != scope or store.disabled(ref):
                return False
            if ref.startswith("claim-") and ref not in allowed:
                value = store.get(ref, "claim")
                return not value.get("method") and (value.get("series") or "").startswith("desktop-fact:")
            return event.get("failures", False) or not ref.startswith("failure-")
        if action == "cognitive.closeout":
            return closeout(store, scope, event["record"])
        if action == "cognitive.window":
            return progress(store, scope, event, authorize)
        if action == "cognitive.read":
            ref = event["claim"]
            assessment = dispatch(store, "assess", scope, {"claim": ref, "environment": event["environment"]}, authorize=authorize)
            if assessment["use_status"] != "allow_direct":
                return {"status": "REVALIDATE", "assessment": assessment}
            description = dispatch(store, "describe", scope, {"ref": ref}, authorize=authorize)
            part = dispatch(store, "read", scope, {"ref": ref, "sha256_expected": description["sha256"]}, authorize=authorize)
            return {"status": "READY", **part}
    raise CognitiveError("unsupported Desktop cognition action")
