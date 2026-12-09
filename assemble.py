"""Materialize the public Hippo Harness source tree from its pinned Git upstream."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent
LOCK = json.loads((ROOT / "source-lock.json").read_text("utf-8"))


def git(directory, *arguments, **options):
    command = ["git", "-C", str(directory), "-c", "core.longpaths=true", "-c",
               "core.autocrlf=false", *arguments]
    return subprocess.run(command, check=True, **options)


def object_id(directory, *arguments):
    return git(directory, *arguments, capture_output=True).stdout.decode("ascii").strip()


def assemble(destination, local_upstream=None):
    destination = destination.resolve()
    if destination.exists():
        raise ValueError("Choose a destination that does not already exist.")
    if not destination.parent.is_dir():
        raise ValueError("The destination's parent directory must exist.")
    overlay = ROOT / "overlay"
    if destination.is_relative_to(overlay):
        raise ValueError("Choose a destination outside the overlay.")
    origin = local_upstream.resolve(strict=True).as_uri() if local_upstream else LOCK["upstream"]["url"]
    with tempfile.TemporaryDirectory(prefix=".hippo-source-", dir=destination.parent) as temp:
        staging = Path(temp) / "source"
        staging.mkdir()
        git(staging, "init", "-q")
        git(staging, "config", "core.autocrlf", "false")
        git(staging, "config", "core.longpaths", "true")
        # Avoid importing a local author's identity, hooks, signing policy or unrelated refs.
        hooks = staging / ".git" / "no-hooks"
        hooks.mkdir()
        git(staging, "config", "core.hooksPath", ".git/no-hooks")
        base = LOCK["upstream"]
        git(staging, "fetch", "--no-tags", "--depth=1", origin, base["commit"])
        if (object_id(staging, "rev-parse", "FETCH_HEAD") != base["commit"] or
                object_id(staging, "rev-parse", "FETCH_HEAD^{tree}") != base["tree"]):
            raise ValueError("Upstream commit or tree identity does not match source-lock.json.")
        git(staging, "checkout", "-q", "-b", "hippo-source", base["commit"])
        paths = []
        for item in sorted(overlay.rglob("*")):
            if item.is_symlink():
                raise ValueError(f"Unexpected symbolic link in overlay: {item.name}")
            if not item.is_file():
                continue
            path = item.relative_to(overlay)
            if any(part.lower() == ".git" for part in path.parts):
                raise ValueError("Unexpected Git metadata in overlay.")
            target = staging / path
            if target.is_symlink() or not target.resolve().is_relative_to(staging):
                raise ValueError(f"Unexpected target for overlay file: {path}")
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(item, target)
            paths.append(path.as_posix().encode("utf-8"))
        git(staging, "--literal-pathspecs", "add", "-f", "--pathspec-from-file=-",
            "--pathspec-file-nul", input=b"\0".join(paths) + b"\0")
        tree = object_id(staging, "write-tree")
        if tree != LOCK["publicTree"]:
            raise ValueError(f"Public tree identity mismatch: {tree}.")
        environment = dict(os.environ, GIT_AUTHOR_DATE=LOCK["sourceDate"],
                           GIT_COMMITTER_DATE=LOCK["sourceDate"],
                           GIT_AUTHOR_NAME="Hippo Harness", GIT_COMMITTER_NAME="Hippo Harness",
                           GIT_AUTHOR_EMAIL="source@example.invalid",
                           GIT_COMMITTER_EMAIL="source@example.invalid")
        git(staging, "commit", "-q", "--no-gpg-sign", "-m", "Assemble Hippo Harness public sources", env=environment)
        git(staging, "config", "--unset", "core.hooksPath")
        hooks.rmdir()
        if destination.exists():
            raise FileExistsError(destination)
        staging.rename(destination)
    return tree


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--local-upstream", type=Path,
                        help="Read the pinned upstream commit from an existing Git checkout or bare mirror.")
    args = parser.parse_args()
    try:
        print(f"Ready. Git tree {assemble(args.destination, args.local_upstream)}")
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")
