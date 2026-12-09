"""Desktop owner actions over the scoped, append-only Cognitive Runtime store."""
from contextlib import contextmanager
import json
from uuid import UUID

from codex_memory.cognitive.cli import dispatch
from codex_memory.cognitive.contracts import CognitiveError, digest
from codex_memory.cognitive.knowledge import Knowledge, matching_terms
from codex_memory.cognitive.store import CognitiveStore
from codex_memory.memory_security import SecretRejected, reject_secrets


class ReviewError(ValueError):
    """Expected owner action failure with a safe, localizable code."""


class DesktopStore(CognitiveStore):
    """Keep withdrawn records in history while excluding them from Runtime discovery."""

    def disabled(self, ref):
        return self.connection.execute(
            "SELECT 1 FROM history WHERE subject=? AND kind='desktop_disabled' LIMIT 1", (ref,)
        ).fetchone() is not None

    def objects(self, kind):
        if kind not in ("claim", "constraint", "failure"):
            return super().objects(kind)
        rows = self.connection.execute("""
            SELECT id FROM objects WHERE kind=? AND NOT EXISTS
            (SELECT 1 FROM history WHERE subject=objects.id AND kind='desktop_disabled')
            ORDER BY objects.rowid""", (kind,))
        return [(row[0], self.get(row[0], kind)) for row in rows]


class ReviewStore(DesktopStore):
    """Group operator evidence, native revisions and the idempotency receipt atomically."""

    @contextmanager
    def transaction(self):
        # Runtime operations own their transactions. Nested work here stays inside the owner edit.
        if not self.connection.in_transaction:
            with super().transaction():
                yield
            return
        self.connection.execute("SAVEPOINT desktop_review_step")
        try:
            yield
        except BaseException:
            self.connection.execute("ROLLBACK TO desktop_review_step")
            raise
        finally:
            self.connection.execute("RELEASE desktop_review_step")


KINDS = {"claim", "constraint", "failure", "task_progress"}
PUBLIC = {"constraint": "constraint", "failure": "failure", "task_progress": "checkpoint"}
PAGE = 24


def fact_candidates(store, scope, query):
    rows = store.connection.execute("""
        SELECT subject,payload FROM history WHERE kind='desktop_fact_terms'
        AND json_extract(payload,'$.scope')=? ORDER BY seq DESC""", (scope,))
    refs = []
    for ref, raw in rows:
        if matching_terms(json.loads(raw)["terms"], query) and not store.disabled(ref):
            if not any(e["kind"] == "superseded" for e in store.events(ref)):
                refs.append(ref)
        if len(refs) == 8:
            break
    return refs


def owned(store, scope, ref):
    try:
        kind = store.kind(ref)
    except CognitiveError as exc:
        raise ReviewError("COGNITION_SCOPE") from exc
    if kind not in KINDS:
        raise ReviewError("COGNITION_SCOPE")
    value = store.get(ref, kind)
    if value.get("scope") != scope:
        raise ReviewError("COGNITION_SCOPE")
    return kind, value


def public_kind(kind, value):
    return ("method" if value.get("method") else "fact") if kind == "claim" else PUBLIC[kind]


def revision(store, value, history):
    predecessor = (value.get("predecessor") or value.get("previous")
                   or next((e["payload"]["previous"] for e in history if e["kind"] == "desktop_revision"), None))
    if not predecessor:
        return 1
    # Runtime refs are immutable. Never follow a revision link into another scope.
    seen = set()
    while predecessor and predecessor not in seen:
        seen.add(predecessor)
        old = store.get(predecessor)
        if old.get("scope") != value["scope"]:
            raise ReviewError("COGNITION_SCOPE")
        predecessor = (old.get("predecessor") or old.get("previous")
                       or next((e["payload"]["previous"] for e in store.events(predecessor)
                                if e["kind"] == "desktop_revision"), None))
    return len(seen) + 1


def evidence_refs(item):
    return list(dict.fromkeys([*item.get("evidence_refs", ()),
                               *(item[k] for k in ("evidence_ref", "finish_evidence", "check_ref") if item.get(k))]))


def linked_evidence(store, scope, item, history):
    refs = evidence_refs(item)
    if state := item.get("spec", {}).get("state"):
        for name in ("completed", "unknown_operations", "resolved_operations"):
            for operation in state.get(name, ()):
                refs.extend(evidence_refs(operation))
    checks = list(item.get("verification_refs", ()))
    for event in history:
        payload = event["payload"]
        if payload.get("scope", scope) != scope:
            continue
        refs.extend(evidence_refs(payload))
        if payload.get("verification_ref"):
            checks.append(payload["verification_ref"])
    for check in dict.fromkeys(checks):
        refs.extend(evidence_refs(Knowledge(store).source(check, scope, "verification")))
    return list(dict.fromkeys(refs))


def summary(store, ref, kind, item):
    history = store.events(ref)
    retired = {"constraint_superseded", "superseded"}
    state = ("disabled" if store.disabled(ref) else
             "superseded" if any(e["kind"] in retired for e in history) else
             item.get("status", "saved"))
    proofs = evidence_refs(item)
    source = item.get("authority_ref") or (store.get(proofs[0], "evidence")["source_ref"] if proofs else ref)
    return {"ref": ref, "kind": public_kind(kind, item), "state": state, "version": revision(store, item, history),
            "title": str(item.get("statement") or item.get("observed_behavior") or item.get("spec", {}).get("goal") or ref)[:220],
            "source": source, "etag": history[-1]["seq"] if history else 0}


def listing(store, scope, event):
    kind, query, cursor = event.get("kind", "all"), event.get("query", ""), event.get("before")
    if kind not in {"all", "fact", "constraint", "method", "failure", "checkpoint"} or not isinstance(query, str) or len(query) > 300:
        raise ReviewError("COGNITION_INPUT")
    if cursor is not None and (type(cursor) is not int or cursor < 1):
        raise ReviewError("COGNITION_INPUT")
    # Select only the requesting project/member before decoding or displaying any payload.
    rows = store.connection.execute("""
        SELECT o.rowid,o.id,o.kind FROM objects AS o WHERE o.kind IN ('claim','constraint','failure','task_progress')
        AND json_extract(o.payload,'$.scope')=:scope AND (:before IS NULL OR o.rowid<:before)
        AND (:kind='all' OR :kind=CASE o.kind WHEN 'claim' THEN CASE WHEN json_type(o.payload,'$.method') IS NULL THEN 'fact' ELSE 'method' END
            WHEN 'task_progress' THEN 'checkpoint' ELSE o.kind END)
        AND (:query='' OR instr(lower(o.payload),lower(:query))>0 OR instr(o.id,:query)>0
            OR EXISTS (SELECT 1 FROM json_each(o.payload,'$.evidence_refs') AS link JOIN objects AS e ON e.id=link.value
                WHERE e.kind='evidence' AND json_extract(e.payload,'$.metadata.scope')=:scope
                AND instr(lower(json_extract(e.payload,'$.source_ref')),lower(:query))>0)
            OR EXISTS (SELECT 1 FROM history AS h WHERE h.subject=o.id AND h.kind IN ('experience_saved','experience_applied','desktop_fact_terms')
                AND json_extract(h.payload,'$.scope')=:scope AND instr(lower(h.payload),lower(:query))>0))
        ORDER BY o.rowid DESC LIMIT :limit""",
        {"scope":scope,"before":cursor,"kind":kind,"query":query,"limit":PAGE+1}).fetchall()
    records = [summary(store, ref, kind, store.get(ref, kind)) for _, ref, kind in rows[:PAGE]]
    return {"records": records, "next": rows[PAGE - 1][0] if len(rows) > PAGE else None}


def detail(store, scope, ref):
    kind, item = owned(store, scope, ref)
    history = store.events(ref)
    record = {**summary(store, ref, kind, item), "text": item.get("statement") or item.get("observed_behavior"),
              "conditions": item.get("conditions", {}), "environmentKeys": item.get("environment_keys", []),
              "method": item.get("method"), "series": item.get("series"), "predecessor": item.get("predecessor"),
              "terms": next((e["payload"]["terms"] for e in reversed(history) if e["kind"] == "desktop_fact_terms"), [])}
    if kind == "failure":
        record["failure"] = {k: item.get(k) for k in ("cause", "failure_reason", "failed_hypothesis", "alternatives", "revisit_when", "action", "task_id")}
    if kind == "task_progress":
        spec, state = item["spec"], item["spec"]["state"]
        record["checkpoint"] = {"task": spec["task_id"], "previous": item.get("previous"), "status": item["status"],
            "pending": state.get("pending", []), "next": state.get("next_steps", []), "unknown": state.get("unknown_operations", []),
            "completed": state.get("completed", []), "window": state.get("host", {}).get("session"), "acceptance": spec.get("acceptance_criteria", [])}
    sources = []
    for fid in linked_evidence(store, scope, item, history):
        evidence = Knowledge(store).source(fid, scope, "evidence")
        sources.append({"ref": fid, "source": evidence["source_ref"], "type": evidence["source_type"],
                        "producer": evidence["producer"], "sha256": evidence["blob"]["sha256"], "bytes": evidence["blob"]["byte_size"]})
    events = []
    for e in history:
        p = e["payload"]
        events.append({"kind": e["kind"], "at": e["created_at"], **{k: p[k] for k in
            ("task_id", "evidence_ref", "verification_ref", "outcome", "reason", "replacement", "previous") if p.get(k)}})
    return {"record": record, "sources": sources, "history": events}


def change(store, scope, event):
    try:
        request = str(UUID(event["requestId"]))
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise ReviewError("COGNITION_INPUT") from exc
    op, ref = event["action"], event.get("ref")
    signature = digest({k:v for k,v in event.items() if k not in {"home","scope","requestId"}})
    subject = "desktop-review:" + digest([scope, request])
    with store.transaction():
        previous = store.events(subject)
        if previous:
            if previous[0]["payload"]["signature"] != signature:
                raise ReviewError("COGNITION_CONFLICT")
            return previous[0]["payload"]["result"]
        if op != "cognitive.add":
            kind, item = owned(store, scope, ref)
            selected = summary(store, ref, kind, item)
            if selected["etag"] != event.get("etag") or selected["state"] in ("disabled","superseded"):
                raise ReviewError("COGNITION_CONFLICT")
            if kind == "task_progress":
                raise ReviewError("COGNITION_READ_ONLY")
        if op == "cognitive.disable":
            store.event("desktop_disabled", ref, {"scope": scope, "reason": "withdrawn by the workspace owner"})
            result = {"ref": ref, "state": "disabled", "physicalDeletion": False}
        else:
            text = event.get("text")
            if not isinstance(text,str) or not 0 < len(text.strip()) <= 12000:
                raise ReviewError("COGNITION_INPUT")
            if op == "cognitive.add":
                kind = {"fact":"claim","constraint":"constraint"}.get(event.get("kind"))
                if not kind:
                    raise ReviewError("COGNITION_INPUT")
            elif kind not in ("claim","constraint") or item.get("method"):
                raise ReviewError("COGNITION_READ_ONLY")
            source = event.get("ownerSource") or "hippo-owner:" + request
            proof = dispatch(store, "evidence", scope, {"text": text, "source_type": "user_instruction",
                "producer": "hippo-desktop-owner", "source_ref": source, "occurrence_id": request})["ref"]
            if kind == "constraint":
                params = {"statement": text, "evidence": proof}
                if ref:
                    params["old"] = ref
                successor = dispatch(store, "replace-constraint" if ref else "constraint", scope, params)["ref"]
            else:
                params = {"statement": text, "evidence_refs": [proof], "series": "desktop-fact:"+request}
                if ref:
                    for key in ("series","conditions","environment_keys","dependencies","time_sensitive","review_after"):
                        if key in item:
                            params[key] = item[key]
                    if item.get("series"):
                        params["predecessor"] = ref
                    params["evidence_refs"] = list(dict.fromkeys([*item.get("evidence_refs",()),proof]))
                successor = dispatch(store, "claim", scope, params)["ref"]
                if ref:
                    store.event("superseded", ref, {"scope": scope, "replacement": successor, "evidence_ref": proof})
                terms = event.get("terms") or []
                if not isinstance(terms,list) or len(terms)>16 or any(not isinstance(term,str) or len(term)>100 for term in terms):
                    raise ReviewError("COGNITION_INPUT")
                if terms:
                    store.event("desktop_fact_terms", successor, {"scope": scope, "terms": terms})
            store.event("desktop_revision" if ref else "desktop_created", successor,
                        {"scope": scope, "evidence_ref": proof, **({"previous":ref} if ref else {})})
            result = {"ref": successor, "state": "saved"}
        store.event("desktop_review_receipt", subject, {"signature": signature, "result": result})
        return result


def manage(store, event):
    scope, op, ref = event["scope"], event["action"], event.get("ref")
    if op == "cognitive.list":
        return listing(store, scope, event)
    if op == "cognitive.detail":
        return detail(store, scope, ref)
    if op == "cognitive.assess":
        kind, _ = owned(store, scope, ref)
        if kind != "claim":
            raise ReviewError("COGNITION_READ_ONLY")
        assessment = dispatch(store, "assess", scope, {"claim":ref,"environment":event["environment"]},
                              authorize=lambda fid, owner: owner == scope and not store.disabled(fid))
        return {"assessment": assessment}
    if op == "cognitive.source":
        _, item = owned(store, scope, ref)
        proof = event.get("evidence")
        if proof not in linked_evidence(store, scope, item, store.events(ref)):
            raise ReviewError("COGNITION_SCOPE")
        info = dispatch(store, "describe", scope, {"ref": proof})
        offset = event.get("offset",0)
        if type(offset) is not int or not 0 <= offset <= info["byte_size"]:
            raise ReviewError("COGNITION_INPUT")
        result = dispatch(store,"read",scope,{"ref":proof,"sha256_expected":info["sha256"],"start":offset,
                                               "end":min(offset+8192,info["byte_size"])})
        return {"base64": result["base64"], "end": result["end"],
                "bytes": info["byte_size"], "sha256": info["sha256"]}
    return change(store, scope, event)


PERSONAL_SCOPE = "hippo-personal/desktop-owner"


def personal(store, event):
    """Personal claims and their explicit read audiences share the existing Runtime transaction."""
    scope, op, caller = event["scope"], event["operation"], event["caller"]
    if scope != PERSONAL_SCOPE:
        raise ReviewError("COGNITION_SCOPE")
    space, window = caller["space"], caller.get("task")
    audience = [space, f"{space}/{window}" if window else ""]
    ref = event.get("ref")
    # Filter by the latest grant inside SQLite before fetching an object's statement or evidence.
    sql = """SELECT h.subject,h.seq,h.payload FROM history h
      WHERE h.kind='desktop_personal_scope' AND h.seq=(SELECT max(n.seq) FROM history n
        WHERE n.subject=h.subject AND n.kind=h.kind) AND (:ref IS NULL OR h.subject=:ref)
      AND NOT EXISTS(SELECT 1 FROM history d WHERE d.subject=h.subject AND d.kind='desktop_disabled')
      AND ((:owner=1 AND json_extract(h.payload,'$.origin')=:space)
       OR EXISTS(SELECT 1 FROM json_each(h.payload,'$.grants') g WHERE g.value IN (:space,:window)))
      AND (:lookup=0 OR :ref IS NOT NULL OR EXISTS (
        SELECT 1 FROM json_each(h.payload,'$.terms') p JOIN json_each(:terms) t ON p.value=t.value))
      ORDER BY (SELECT count(*) FROM json_each(h.payload,'$.terms') p JOIN json_each(:terms) t ON p.value=t.value) DESC,h.seq DESC LIMIT :cap"""
    owner = op in {"list", "grant", "revoke", "forget"}
    terms = event.get("terms") or []
    if not isinstance(terms, list) or len(terms) > 48:
        raise ReviewError("COGNITION_INPUT")
    def locations():
        return store.connection.execute(sql, {"ref": ref, "owner": int(owner), "space": space,
            "window": audience[1], "lookup": int(op == "recall"), "terms": json.dumps(terms), "cap": 4 if op=="recall" else 36}).fetchall()
    with store.transaction():
        if op in {"list","recall"}:
            records = []
            for rid, seq, payload in locations():
                rule = json.loads(payload)
                if store.disabled(rid):
                    continue
                item = store.get(rid, "claim")
                check = evidence_refs(item)
                evidence = Knowledge(store).source(check[0], scope, "evidence")
                rec = {"ref":rid,"version":1,"etag":seq,"category":rule["category"],
                    "text":item["statement"][:(600 if op=="recall" else 2000)],
                    "source":evidence["source_ref"],"evidence":check[0],"domain":"personal"}
                if op == "list" and rule["origin"]==space:
                    rec.update(owner=True,grants=rule["grants"])
                records.append(rec)
            return {"records":records}
        request = event.get("requestId")
        try:
            UUID(request)
        except (ValueError, TypeError, AttributeError) as exc:
            raise ReviewError("COGNITION_INPUT") from exc
        receipt = "personal-write:" + digest([space, request])
        signature = digest({k:v for k,v in event.items() if k not in {"home","requestId"}})
        previous = store.events(receipt)
        if previous:
            if previous[0]["payload"]["signature"] != signature:
                raise ReviewError("COGNITION_CONFLICT")
            return previous[0]["payload"]["result"]
        if op == "save":
            try:
                reject_secrets(statement=event["text"],value=None)
            except SecretRejected as exc:
                raise ReviewError("COGNITION_REFUSED") from exc
            values = {"scope":scope,"action":"cognitive.add","kind":"fact","text":event["text"],
                "requestId":request,"terms":terms[:16],"ownerSource":event["ownerSource"]}
            ref = change(store,scope,values)["ref"]
            rule = {"origin":space,"category":event["category"],"terms":terms[:32],
                    "grants":[event["target"]] if event.get("target") else []}
        elif op in {"grant","revoke","forget"}:
            rows = locations()
            if len(rows)!=1:
                raise ReviewError("COGNITION_SCOPE")
            _, seq, payload = rows[0]
            rule = json.loads(payload)
            if rule["origin"]!=space:
                raise ReviewError("COGNITION_SCOPE")
            if seq!=event.get("etag") or store.disabled(ref):
                raise ReviewError("COGNITION_CONFLICT")
            if op=="forget":
                store.event("desktop_disabled",ref,{"scope":scope,"reason":"owner withdrew personal memory"})
                rule["grants"]=[]
            else:
                target = event["target"]
                grants = set(rule["grants"])
                if op=="grant":
                    grants.add(target)
                else:
                    grants.discard(target)
                if len(grants)>64:
                    raise ReviewError("COGNITION_INPUT")
                rule["grants"]=sorted(grants)
        else:
            raise ReviewError("COGNITION_INPUT")
        store.event("desktop_personal_scope",ref,rule)
        result={"ref":ref,"version":1}
        store.event("desktop_personal_write",receipt,{"signature":signature,"result":result})
        return result
