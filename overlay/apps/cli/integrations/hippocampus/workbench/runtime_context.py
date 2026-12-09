"""Use the selected Hippocampus Runtime's pure cognition APIs on workbench-owned evidence."""
import hashlib
from importlib.metadata import version
import json
from pathlib import Path
import sys
from uuid import UUID

def load_wheel(path):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from installation import COGNITIVE_IDENTITY
    wheel = Path(path)
    if not wheel.is_absolute() or wheel.is_symlink() or wheel.resolve() != wheel:
        raise ValueError("invalid cognitive wheel path")
    expected = COGNITIVE_IDENTITY["sha256"]
    root = Path(__file__).resolve().parents[5]
    if (root / ".git").is_dir() and not (root / "hippo-release.json").exists():
        from source_runtime import read_binding
        binding = read_binding()
        if binding:
            if Path(binding["wheel"]) != wheel:
                raise ValueError("unregistered source wheel")
            expected = binding["identity"]["sha256"]
    with wheel.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError("cognitive wheel checksum mismatch")
    sys.path.insert(0, str(wheel))


def main():
    if sys.argv[1:] == ["--identity"]:
        import codex_memory.cognitive.presentation as presentation
        import codex_memory.memory_security as security
        return {"version": version("codex-memory-runtime"),
                "sources": {mod.__name__: hashlib.sha256(Path(mod.__file__).read_bytes()).hexdigest()
                            for mod in (presentation, security)}}
    event = json.load(sys.stdin.buffer)
    if len(sys.argv) == 3 and sys.argv[1] == "--wheel":
        load_wheel(sys.argv[2])
        if event["action"].startswith("cognitive."):
            from cognitive_desktop import handle
            return handle(event)
    elif sys.argv[1:]:
        raise ValueError("invalid runtime arguments")
    if event["action"] == "runtime.identity":
        import codex_memory.cognitive.presentation as presentation
        return {"version": version("codex-memory-runtime"), "module": presentation.__name__,
                "path": presentation.__file__, "python": sys.executable}
    from codex_memory.memory_security import reject_secrets
    if event["action"] in ("exchange.put", "exchange.read"):
        from codex_memory.blob_store import BlobStore
        store = BlobStore(Path(event["container"]) / "blobs")
        if event["action"] == "exchange.put":
            reject_secrets(statement=event["text"], value=None)
            ref = store.put_bytes(event["text"].encode("utf-8"))
            return {"sha": ref.sha256, "bytes": ref.byte_size}
        data = store.read_sha256(event["sha"])
        return {"text": data.decode("utf-8"), "sha": hashlib.sha256(data).hexdigest()}
    if event["action"] == "skill":
        reject_secrets(statement=event["text"], value=None)
        return {"checked": True}
    if event["action"] != "handoff":
        raise ValueError("unknown context operation")
    from codex_memory.cognitive.presentation import worker_request
    window = str(UUID(event["window"]))
    task = str(UUID(event["pack"]["task"]))
    context = event["text"]
    sha = hashlib.sha256(context.encode("utf-8")).hexdigest()
    request = worker_request(
        {"task_id": task, "attempt_id": window, "execution_generation": event["generation"],
         "worker_view_ref": "handoff:" + window + "#" + sha},
        {"context": context}, available=event["limit"])
    return request


if __name__ == "__main__":
    try:
        out = main()
    except Exception as error:
        # Exception messages can contain material from a rejected input.
        print(type(error).__name__, file=sys.stderr)
        sys.exit(1)
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
