"""Exercise preview publication and lease/recovery behavior with a tiny carrier."""
import contextlib
import errno
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import develop_preview as builder
import launcher_logs
import preview_overlay as overlay


class PreviewLifecycle(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="hippo-preview-test-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "preview"
        self.seed = self.root.with_name("carrier")
        (self.seed / "app").mkdir(parents=True)
        (self.seed / "app/hippo-release.json").write_bytes(b"carrier")
        self.compiler = self.seed / "compiler"
        self.compiler.write_bytes(b"compiler")
        self.body = b"first"
        self.key = (builder.WORKBENCH / "hippo.mjs").as_posix()
        self.enterContext(patch.object(builder, "ESBUILD", builder.sha(self.compiler)))
        self.enterContext(patch.object(builder, "release_at", return_value={"format": 4, "revision": "seed", "cognitiveRuntime": True}))
        self.enterContext(patch.object(builder, "sources", return_value={}))
        self.enterContext(patch.object(builder, "compile_modules", side_effect=lambda *_: ({"app/" + self.key: self.body}, [self.key])))

    def publish(self, body):
        self.body = body
        with contextlib.redirect_stdout(io.StringIO()):
            builder.develop(self.seed, self.root, self.compiler)
        return self.current()

    def current(self):
        return overlay.build_path(self.root, builder.read_index(self.root)["current"])

    def test_concurrent_readers_and_paused_recovery_protect_prior_generation(self):
        first = self.publish(b"one")
        with overlay.lease(self.root), overlay.lease(self.root):
            with self.assertRaisesRegex(ValueError, "open"):
                self.publish(b"busy")
        self.publish(b"two")
        profile = self.root.with_name("home")
        profile.mkdir()
        (profile / ".hippo-workbench").write_text("hippo-workbench/v1\n", encoding="utf-8")
        with contextlib.closing(sqlite3.connect(profile / "workbench.sqlite")) as db:
            db.execute("CREATE TABLE state(id INTEGER PRIMARY KEY, body TEXT)")
            db.execute("INSERT INTO state VALUES(1,?)", (json.dumps({"tasks":[{"state":"blocked"}]}),))
            db.commit()
        overlay.pin(self.root, first, profile)
        third=self.publish(b"three")
        self.assertEqual(sorted(self.root.glob("g-*")), sorted([first,third]))
        overlay.pin(self.root, third, profile)
        with self.assertRaisesRegex(ValueError, "unfinished"):
            self.publish(b"four")
        self.assertEqual(self.current(), third)
        with contextlib.closing(sqlite3.connect(profile / "workbench.sqlite")) as db:
            db.execute("UPDATE state SET body=?", (json.dumps({"tasks":[{"state":"completed"}]}),))
            db.commit()
        fourth=self.publish(b"four")
        self.assertEqual(sorted(self.root.glob("g-*")), sorted([third,fourth]))
        self.assertEqual(self.publish(b"four"),fourth)
        self.assertFalse(any(p.name in ("node_modules","python","electron","runtime") for p in self.root.rglob("*")))
        self.assertEqual((self.seed / "app/hippo-release.json").read_bytes(), b"carrier")

    def test_out_of_space_keeps_last_publication_and_unique_files(self):
        first = self.publish(b"one")
        real_atomic = builder.atomic_file
        def disk_full(path, data):
            if path.name == "hippo.mjs":
                raise OSError(errno.ENOSPC, "no space left")
            real_atomic(path, data)
        with patch.object(builder, "atomic_file", side_effect=disk_full):
            with self.assertRaises(OSError):
                self.publish(b"two")
        self.assertEqual(self.current(), first)
        self.assertEqual(list(self.root.glob("g-*")), [first])
        overlay.verify_assets(first, overlay.build_record(first))
        self.publish(b"two")
        unique = first / "user-note.md"
        unique.write_text("keep", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Unregistered"):
            self.publish(b"three")
        self.assertEqual(unique.read_text(), "keep")


class LauncherDiagnostics(unittest.TestCase):
    def test_rotation_keeps_two_segments_and_preserves_old_logs_and_unresolved_task(self):
        with tempfile.TemporaryDirectory(prefix="hippo-log-test-") as temp:
            home = Path(temp).resolve()
            legacy = home / "backend.log"
            legacy.write_bytes(b"earlier diagnostic evidence")
            (home / ".hippo-workbench").write_bytes(b"hippo-workbench/v1\n")
            with contextlib.closing(sqlite3.connect(home / "workbench.sqlite")) as db:
                db.execute("CREATE TABLE state(id INTEGER PRIMARY KEY, body TEXT)")
                db.execute("INSERT INTO state VALUES(1,?)", (json.dumps({"tasks":[{"state":"blocked"}]}),))
                db.commit()
            root = launcher_logs.diagnostic_root(home)
            path = root / "backend.log"
            content = bytes(range(200))
            launcher_logs.copy_diagnostics(io.BytesIO(content), path, 64)
            self.assertEqual((root / "backend.previous.log").read_bytes(), content[128:192])
            self.assertEqual(path.read_bytes(), content[192:])
            launcher_logs.copy_diagnostics(io.BytesIO(b"more"), path, 64)
            self.assertEqual(path.read_bytes(), content[192:] + b"more")
            self.assertEqual(legacy.read_bytes(), b"earlier diagnostic evidence")
            self.assertTrue(overlay.needs_recovery(home))

    def test_busy_or_full_diagnostic_sink_drains_the_real_child(self):
        with tempfile.TemporaryDirectory(prefix="hippo-log-drain-") as temp:
            home = Path(temp).resolve()
            root = launcher_logs.diagnostic_root(home)
            selected = root / "desktop.log"
            asset = home / "selected.txt"
            asset.write_bytes(b"unique")
            os.link(asset, selected)
            payload = "import sys; sys.stdout.buffer.write(b'x'*(2*1024*1024)); sys.stdout.flush()"
            diagnostics = io.StringIO()
            with contextlib.redirect_stderr(diagnostics), contextlib.ExitStack() as drains:
                child = subprocess.Popen([sys.executable, "-I", "-B", "-c", payload], stdout=subprocess.PIPE)
                launcher_logs.follow_output(child, selected, drains)
                self.assertEqual(child.wait(timeout=10), 0)
            self.assertIn("Unexpected launcher diagnostic", diagnostics.getvalue())
            self.assertEqual(asset.read_bytes(), b"unique")
            with contextlib.redirect_stderr(diagnostics), contextlib.ExitStack() as drains:
                child = subprocess.Popen([sys.executable, "-I", "-B", "-c", payload], stdout=subprocess.PIPE)
                with patch.object(launcher_logs,"copy_diagnostics",side_effect=OSError(errno.ENOSPC,"disk full")):
                    launcher_logs.follow_output(child, root / "backend.log", drains)
                    self.assertEqual(child.wait(timeout=10), 0)
            self.assertIn("disk full", diagnostics.getvalue())


if __name__ == "__main__":
    unittest.main()
