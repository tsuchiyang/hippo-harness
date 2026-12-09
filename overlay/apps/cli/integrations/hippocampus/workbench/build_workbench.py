"""Build the standalone Hippo desktop backend from the current source tree."""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from pack_w3 import REPO, backend_command

REFERENCE = "c9879635dff5dff23127abef5e7ee0edac69798e1230531ce81671c2a29c6b44"


def compiler_from_workspace():
    # Resolve the Windows esbuild executable through the pinned tsx dependency.
    script = """
    const { dirname } = require('node:path')
    const parent = require.resolve('tsx/package.json')
    const pkg = require.resolve('esbuild/package.json', { paths: [dirname(parent)] })
    console.log(require.resolve('@esbuild/win32-x64/esbuild.exe', { paths: [dirname(pkg)] }))
    """
    return Path(subprocess.check_output(["node", "-e", script], cwd=REPO, text=True).strip())


def build(compiler, verify):
    output = HERE / "hippo.mjs"
    with tempfile.TemporaryDirectory(prefix=".hippo-build-", dir=HERE) as temp:
        draft = Path(temp) / output.name
        subprocess.run([*backend_command(compiler), "--outfile=" + str(draft)], cwd=REPO, check=True)
        with draft.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if verify and digest != REFERENCE:
            raise ValueError(f"The backend differs from the reference release: {digest}.")
        os.replace(draft, output)
    return digest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--esbuild", type=Path, help="Optional path to the pinned esbuild 0.28.2 binary.")
    parser.add_argument("--verify-release", action="store_true", help="Check the published Phase 2A backend digest.")
    args = parser.parse_args()
    binary = args.esbuild.resolve(strict=True) if args.esbuild else compiler_from_workspace()
    print(build(binary, args.verify_release))
