"""Frozen Runtime check. Inspect delivered bytes and syntax without executing candidate code."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys


def check(plan: Path) -> None:
    baseline = json.loads(plan.read_bytes())
    for name, before in baseline.items():
        path = Path(name)
        if not path.exists():
            if before is not None or name == "reply.md":
                raise ValueError(f"required file missing: {name}")
            continue
        if not path.is_file() or path.is_symlink() or path.stat().st_nlink != 1 or path.stat().st_size > 65_536:
            raise ValueError(f"expected bounded plain text: {name}")
        raw = path.read_bytes()
        if b"\0" in raw or len(raw) > 65_536:
            raise ValueError(f"expected bounded plain text: {name}")
        text = raw.decode("utf-8")
        if name == "reply.md" and not text.removeprefix("\ufeff").strip():
            raise ValueError("reply.md must contain the answer for this turn")
        if hashlib.sha256(raw).hexdigest() == before:
            continue
        suffix = path.suffix.lower()
        if suffix in {".py", ".pyi"}:
            compile(text.removeprefix("\ufeff"), name, "exec", dont_inherit=True)
        elif suffix == ".json":
            json.loads(text.removeprefix("\ufeff"), parse_constant=reject_constant)


def reject_constant(value: str):
    raise ValueError(f"invalid JSON constant: {value}")


if __name__ == "__main__":
    check(Path(sys.argv[1]))
