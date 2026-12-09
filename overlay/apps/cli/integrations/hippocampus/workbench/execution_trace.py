"""Read-only projection of one Hippo task. Original bodies stay in their native stores."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re
import sqlite3


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def pick(obj, keys):
    return {k: obj[k] for k in keys.split() if k in obj}


def anchor(name, data):
    return {"source": name, "sha256": digest(data)}


def reference(value):
    # Arbitrary user-controlled evidence labels, including filenames, are never exported.
    if re.fullmatch(r"(?:job-|xp-|skill-)?[0-9a-fA-F-]{32,64}", value):
        return value
    if re.fullmatch(r"[a-fA-F0-9-]{36}/(?:job-[a-fA-F0-9-]{36}|message:[0-9]+)", value):
        return value
    suffix = value.rsplit("#", 1)[-1]
    if "#" in value and re.fullmatch("[0-9a-f]{64}", suffix):
        return {"refSha256": digest(value.encode()), "fileSha256": suffix}
    return {"refSha256": digest(value.encode())}


def receipt(home, task_id, op, issues):
    expected = op.get("receiptDigest")
    if not expected:
        return None
    if not re.fullmatch("[a-f0-9]{64}", expected) or not re.fullmatch(r"[\w-]+", task_id):
        issues.append({"kind": "invalid-receipt-reference", "operation": op["id"]})
        return None
    rel = "tasks/{}/evidence/{}.{}.tool.json".format(task_id, digest(op["id"].encode()), expected)
    file = home / rel
    valid_path = op.get("receiptPath", "").replace("\\", "/") == rel and file.resolve().is_relative_to(home)
    actual = digest(file.read_bytes()) if valid_path and file.is_file() else None
    if actual != expected:
        issues.append({"kind": "receipt-integrity", "operation": op["id"]})
    return {"source": rel, "sha256": actual, "expected": expected, "verified": actual == expected}


def sessions(home, ids, issues):
    root = home / "dsh/sessions"
    output = {}
    for sid in sorted(ids):
        if not re.fullmatch(r"[\w-]+", sid):
            issues.append({"kind": "invalid-session-id"})
            continue
        files = [f for f in root.glob("*/" + sid + "/session.v4.jsonl") if f.resolve().is_relative_to(home)]
        if len(files) != 1:
            issues.append({"kind": "missing-or-ambiguous-session", "session": sid, "count": len(files)})
            continue
        file = files[0]
        events = []
        with file.open("rb") as stream:
            for number, line in enumerate(stream, 1):
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    issues.append({"kind": "unreadable-session-record", "session": sid, "line": number})
                    continue
                typ, data = row["type"], row.get("data", {})
                if typ not in {"session", "hippocampus/window", "turn/start", "turn/end", "step/start", "step/end",
                               "assistant/message", "tool/call", "tool/result", "job/registered", "job/settled", "user/message"}:
                    continue
                fact = pick(data, "task window generation turn step callId name jobId")
                if typ == "tool/result":
                    fact.update(pick(data.get("message", {}), "toolCallId isError"))
                if typ == "user/message":
                    fact.update(pick(data, "id"))
                if typ == "session":
                    fact.update(pick(row, "id version delegationDepth"))
                fact.update(type=typ, seq=row.get("seq"), **anchor(f"session:{sid}/session.v4.jsonl#L{number}", line.rstrip(b"\r\n")))
                events.append(fact)
        output[sid] = events
    return output


def build(home, *, task=None, attempt=None, operation=None):
    home = Path(home).resolve()
    db = sqlite3.connect((home / "workbench.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        raw = db.execute("SELECT body FROM state WHERE id=1").fetchone()[0]
        state = json.loads(raw)
        matches = []
        for row in state["tasks"]:
            rt = row.get("runtime") or {}
            if (task is not None and row["id"] == task or
                    attempt is not None and any(c["id"] == attempt for c in rt.get("charges", [])) or
                    operation is not None and any(o["id"] == operation for o in rt.get("toolOperations", []))):
                matches.append(row)
        if len(matches) != 1:
            raise ValueError(f"Expected one owning task, found {len(matches)}")
        t = matches[0]
        tid = t["id"]
        event_rows = db.execute("SELECT seq,body FROM events WHERE json_extract(body,'$.taskId')=? ORDER BY seq", (tid,)).fetchall()
    finally:
        db.close()

    rt, compose = t.get("runtime") or {}, t.get("compose") or {}
    loop = rt.get("loop") or {}
    issues, events, attempts, ops = [], [], [], []
    by_step, settlements = defaultdict(list), Counter()
    for seq, body in event_rows:
        e = json.loads(body)
        try:
            details = json.loads(e.get("detail", ""))
        except (ValueError, TypeError):
            details = {}
        safe = pick(details, "attemptId requestId operationId stage generation agentId taskId windowId sessionId turn step") if isinstance(details, dict) else {}
        events.append({**pick(e, "type time seq"), **safe, **anchor(f"sqlite:events/{seq}", body.encode())})
        if e["type"] == "model.settled" and safe.get("attemptId"):
            settlements[safe["attemptId"]] += 1
    known_charges = {c["id"] for c in rt.get("charges", [])}
    for aid, count in settlements.items():
        if aid not in known_charges:
            issues.append({"kind": "settlement-without-charge", "attempt": aid})
        if count > 1:
            issues.append({"kind": "duplicate-settlement", "attempt": aid, "count": count})

    ids = {w["id"] for w in rt.get("windows", [])}
    if t.get("childId"):
        ids.add(t["childId"])
    base = f"sqlite:state/1/tasks/{tid}"
    for c in rt.get("charges", []):
        a = c.get("attempt") or {}
        if a.get("sessionId"):
            ids.add(a["sessionId"])
        if a and (a.get("taskId") != tid or a.get("taskOwnerAgentId") != t["agentId"] or a.get("windowId") != c.get("window")):
            issues.append({"kind": "attempt-owner-mismatch", "attempt": c["id"]})
        wire = a.get("wire") or {}
        item = {**pick(c, "id actor window state local maximumNano estimatedNano costNano input output cacheRead cacheWrite wireIn wireOut"),
                **pick(a, "requestId taskId taskOwnerAgentId agentId sessionId windowId generation turn step iteration stage capacity"),
                "request": pick(wire, "bytes sha256 toolsSha256 messagesSha256 countSource"),
                "receipt": pick(a.get("receipt") or {}, "input output cached cacheRead cacheWrite wireOut wireIn"),
                "admissionEvents": [e["source"] for e in events if e.get("attemptId") == c["id"] and e["type"] == "model.admitted"],
                "providerFingerprint": digest(str(wire["provider"]).encode()) if "provider" in wire else None,
                "settlements": settlements[c["id"]], **anchor(base + "/charges/" + c["id"], encoded(c))}
        attempts.append(item)
        if a.get("stage") == "settled":
            by_step[(a.get("sessionId"), a.get("turn"), a.get("step"))].append(c["id"])
    for op in rt.get("toolOperations", []):
        ids.update(call["session"] for call in op.get("calls", []) if call.get("session"))
    logs = sessions(home, ids, issues)
    native_calls = {}
    native_results = defaultdict(list)
    for sid, records in logs.items():
        for e in records:
            if e["type"] in {"tool/call", "tool/result"}:
                key = (sid, e.get("turn"), e.get("step"), e.get("callId") or e.get("toolCallId"))
                if e["type"] == "tool/call":
                    native_calls[key] = e
                else:
                    native_results[key].append(e["source"])
    registered = set()
    for op in rt.get("toolOperations", []):
        if op.get("task") != tid or op.get("owner") != t["agentId"]:
            issues.append({"kind": "operation-owner-mismatch", "operation": op["id"]})
        calls = []
        for c in op.get("calls", []):
            key = (c["session"], c["turn"], c["step"], c["callId"])
            native = native_calls.get(key)
            candidates = by_step[key[:3]]
            call = {**pick(c, "session window generation turn step callId rootCallId callSeq inputDigest"),
                    "providerAttemptsForStep": candidates, "nativeCall": native["source"] if native else None,
                    "nativeResults": native_results[key]}
            if native and (c.get("callSeq") is None or c["callSeq"] == native["seq"]):
                registered.add(key)
            else:
                issues.append({"kind": "unmatched-native-call", "operation": op["id"], "call": c["callId"]})
            if len(candidates) != 1:
                issues.append({"kind": "ambiguous-or-missing-settled-step", "operation": op["id"], "count": len(candidates)})
            calls.append(call)
        ops.append({**pick(op, "id task agent owner actor goal name source capability phase effect decision nativePolicy inputDigest bodyDigest outputDigest fileDigest resultFailed textBytes nativeJob externalId"),
                    "implementationSource": op.get("source"), "calls": calls, "nativeReceipt": receipt(home, tid, op, issues),
                    "approvals": [pick(v, "id stage outcome") for v in op.get("approvals", [])],
                    **anchor(base + "/toolOperations/" + op["id"], encoded(op))})
    if compose.get("toolBinding") == "h3":
        for sid, turn, step, cid in native_calls.keys() - registered:
            issues.append({"kind": "native-call-without-operation", "session": sid, "call": cid, "turn": turn, "step": step})
    def refs(values):
        return [reference(v) for v in values if isinstance(v, str)]
    verification = loop.get("verification") or {}
    learning = []
    for item in rt.get("learning", []):
        skill = item.get("skill") or {}
        entry = {**pick(item, "id revision goal status"), **anchor(base + "/learning/" + item["id"], encoded(item)),
                 "skill": pick(skill, "id version"), "evidence": refs(skill.get("refs", []))}
        if skill and re.fullmatch(r"[a-f0-9-]{36}", item["id"]) and re.fullmatch(r"[a-f0-9-]{36}", tid):
            path = home / "tasks" / tid / "learning" / item["id"] / "SKILL.md"
            if path.resolve().is_relative_to(home) and path.is_file():
                entry["document"] = anchor(path.relative_to(home).as_posix(), path.read_bytes())
        learning.append(entry)
    inputs = [{**pick(m, "time requestId window delivery"), "index": i, **anchor(base + "/messages/" + str(i), encoded(m))}
              for i, m in enumerate(t.get("messages", [])) if m.get("from") == "user"]
    return {"format": 1, "snapshot": {"seq": state["seq"], **anchor("sqlite:state/1", raw.encode())},
            "task": {**pick(t, "id agentId state stage revision childId"), **pick(compose, "parentId threadId peerId windowBinding requestBinding toolBinding"),
                     "goal": rt.get("goal"), "objectiveSha256": digest(str(compose.get("prompt", t.get("title", ""))).encode())},
            "inputs": inputs, "pins": [pick(a, "id version agentId taskId activatedAt window documentHash learningId") for a in rt.get("activations", [])],
            "providerAuxiliary": [pick(a, "id attemptId requestId windowId actor kind method bytes sha256 stage status responseSha256") for a in rt.get("providerAuxiliary", [])],
            "windows": [pick(w, "id start cursor") for w in rt.get("windows", [])], "sessions": logs,
            "attempts": attempts, "operations": ops,
            "jobs": [pick(j, "id window actor name goal generation status resultBytes resultDigest") for j in rt.get("jobs", [])],
            "externalOperations": [pick(x, "id status jobId") for x in rt.get("operations", [])],
            "workers": [pick(w, "id window sessionId goal status source") for w in rt.get("workers", [])],
            "mail": [pick(m, "id sender recipient senderTask senderWindow task targetWindow correlation replyTo phase receivedAt")
                     for m in state.get("mail", []) if tid in (m.get("task"), m.get("senderTask"))],
            "decisions": [{**pick(h, "taskId agentId goal iteration generation window from to verification budget time"), "refs": refs(h.get("refs", [])),
                           **anchor(base + "/loop/history/" + str(i), encoded(h))} for i, h in enumerate(loop.get("history", []))],
            "verification": {"status": verification.get("status"), "refs": refs(verification.get("refs", [])),
                             "conditions": [{**pick(v, "status"), "key": v["key"].split(":")[0], "refs": refs(v.get("refs", []))}
                                            for v in verification.get("conditions", [])]},
            "learning": learning, "events": events, "issues": issues}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, required=True)
    group = parser.add_mutually_exclusive_group(required=True)
    for name in ("task", "attempt", "operation"):
        group.add_argument("--" + name)
    args = parser.parse_args()
    print(json.dumps(build(**vars(args)), ensure_ascii=True, indent=2))


if __name__ == "__main__":
    main()
