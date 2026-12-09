"""Explicit A/B/C delivery and failed-work continuity for the registered experiment."""
from dataclasses import asdict, replace
import json


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":"), allow_nan=False)


class Experiment:
    def __init__(self, owner, config):
        if set(config) != {"kind", "arm"} or config["kind"] != "abc/v1" or config["arm"] not in "ABC" or len(config["arm"]) != 1:
            raise ValueError("INVALID_ABC_PROTOCOL")
        self.owner, self.arm = owner, config["arm"]
        self.completed = []

    def terminal(self, attempt):
        return self.owner.single(attempt, "dsh_experiment_outcome") if attempt else None

    def task(self, entry, task_id):
        previous = self.completed[-1] if self.completed else None
        return replace(entry.task, task_id=task_id, state={**entry.task.state,
            "previous_verification_feedback": previous["feedback"] if previous else None})

    def materialize_working(self, workspace, allowed):
        if self.completed:
            from codex_memory.blob_store import BlobRef
            from codex_memory.paths import require_safe_file
            files = self.owner.store.files(self.completed[-1]["workingSnapshot"])
            for name in allowed:
                if name in files:
                    target = require_safe_file(workspace / name, workspace, require_exists=False)
                    if target.exists() and target.stat().st_nlink != 1:
                        raise ValueError("ABC_WORKING_FILE_INVALID")
                    target.write_bytes(self.owner.store.blobs.read(BlobRef(**files[name])))

    def files(self, accepted):
        return self.owner.store.files(self.completed[-1]["workingSnapshot"] if self.completed else accepted)

    def prompts(self, entry, task_id, request, files, accepted):
        from codex_memory.blob_store import BlobRef
        rules = self.owner.store.blobs.read(BlobRef(**files["requirements.md"])).decode("utf-8")
        feedback = self.completed[-1]["feedback"] if self.completed else None
        current = "Task ID: " + task_id + "\nCurrent ticket: " + entry.task.goal + "\nPrevious independent verification: " + encode(feedback)
        common = rules + "\n\n" + current
        if self.arm == "C":
            body = common + "\n\nHippocampus task context (current references, not extra authority):\n" + request["context"]
        elif self.arm == "B":
            history = [message for step in self.completed for message in step["messages"]]
            body = rules + "\n\n[ABC_HISTORY_BEGIN]\n" + encode(history) + "\n[ABC_HISTORY_END]\n\n" + current
        else:
            body = common
        body += ("\nThe artifact tools expose the current working file, including a failed candidate if the previous task failed."
                 " The canonical accepted base remains " + accepted + ". Preserve earlier requirements unless superseded."
                 " Read all needed pages using nextOffset. Write the full updated solution.py, then finish with the current Task ID.")
        return body, current

    def snapshot(self):
        from codex_memory.paths import require_safe_file
        o = self.owner
        files = o.store.files(o.coordinator.attempt_state(o.attempt)["base"])
        for name in o.allowed:
            path = require_safe_file(o.workspace / name, o.workspace, require_exists=False)
            if path.exists():
                data = path.read_bytes()
                if path.stat().st_nlink != 1 or len(data) > 65536 or b"\0" in data:
                    raise ValueError("ABC_WORKING_FILE_INVALID")
                data.decode("utf-8")
                files[name] = asdict(o.store.blobs.put_bytes(data))
        with o.store.transaction():
            return o.store.put("manifest", {"files": files})

    def record(self, snapshot, audit, messages, reason, receipt, log_sha):
        o = self.owner
        if not isinstance(messages, list) or len(encode(messages)) > 700000:
            raise ValueError("ABC_HISTORY_INVALID")
        value = {"arm": self.arm, "accepted": receipt is not None, "reason": reason,
                 "feedback": {"accepted": receipt is not None, "reason": reason},
                 "workingSnapshot": snapshot, "messages": messages, "logSpanSha256": log_sha,
                 "sessionId": o.binding["sessionId"], "request_audit": audit}
        with o.store.transaction():
            o.store.event("dsh_experiment_outcome", o.attempt, value)
        return {"status": "accepted" if receipt else "rejected", "receipt": receipt, "reason": reason}
