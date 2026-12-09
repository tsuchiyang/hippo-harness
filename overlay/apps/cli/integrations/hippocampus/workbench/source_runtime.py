"""Bind a public Runtime wheel to a developer checkout for the Windows workbench."""
import argparse
from email.parser import BytesParser
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from zipfile import ZipFile

WORKBENCH = Path(__file__).resolve().parent
CHECKOUT = WORKBENCH.parents[4]
VERSION = "0.1.0a1+hippo.preview.1"


def binding_path():
    # The source assembler creates an ordinary checkout. Portable distributions
    # use their own signed artifact manifest and never read this binding.
    return CHECKOUT / ".git" / "hippo-runtime.json"


def read_binding():
    if (CHECKOUT / "hippo-release.json").exists() or not (CHECKOUT / ".git").is_dir():
        return None
    path = binding_path()
    if not path.is_file():
        return None
    return json.loads(path.read_bytes())


def git(runtime, *args):
    return subprocess.check_output(["git", "-C", str(runtime), *args])


def register(runtime, wheel):
    if not (CHECKOUT / ".git").is_dir() or (CHECKOUT / "hippo-release.json").exists():
        raise ValueError("Run this command inside the assembled source checkout.")
    wheel = wheel.resolve(strict=True)
    runtime = runtime.resolve(strict=True)
    if git(runtime, "status", "--porcelain", "--untracked-files=no").strip():
        raise ValueError("The Runtime checkout has modified tracked files.")
    names = git(runtime, "ls-tree", "-r", "--name-only", "-z", "HEAD", "--", "src/codex_memory")
    modules = {p.decode().removeprefix("src/") for p in names.split(b"\0") if p.endswith(b".py")}
    with ZipFile(wheel) as archive:
        entries = archive.namelist()
        if len(entries) != len(set(entries)):
            raise ValueError("The wheel has duplicate entries.")
        metadata_directory = f"codex_memory_runtime-{VERSION}.dist-info/"
        executable = {p for p in entries if not p.startswith(metadata_directory)}
        if not modules or executable != modules:
            raise ValueError("The wheel module inventory differs from the Runtime checkout.")
        metadata = BytesParser().parsebytes(archive.read(metadata_directory + "METADATA"))
        if metadata.get("Name") != "codex-memory-runtime" or metadata.get("Version") != VERSION:
            raise ValueError("Unexpected Runtime wheel distribution or version.")
        for module in sorted(modules):
            source = (runtime / "src" / module).read_bytes().replace(b"\r\n", b"\n")
            if archive.read(module).replace(b"\r\n", b"\n") != source:
                raise ValueError(f"Runtime source differs for {module}.")
    with wheel.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    identity = {"version": VERSION, "revision": git(runtime, "rev-parse", "HEAD").decode().strip(),
                "tree": git(runtime, "rev-parse", "HEAD^{tree}").decode().strip(), "sha256": digest}
    binding = {"runtime": str(runtime), "wheel": str(wheel), "identity": identity}
    path = binding_path()
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as temporary:
        json.dump(binding, temporary)
    try:
        os.replace(temporary.name, path)
    finally:
        Path(temporary.name).unlink(missing_ok=True)
    return identity


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path, help="A clean public Hippocampus Runtime checkout.")
    parser.add_argument("wheel", type=Path, help="The wheel built from that checkout.")
    args = parser.parse_args()
    print(json.dumps(register(args.runtime, args.wheel)))
