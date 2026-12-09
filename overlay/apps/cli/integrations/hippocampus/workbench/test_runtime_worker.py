"""Offline driver tests. Fake CLI processes never load Runtime or contact a provider."""
from __future__ import annotations

import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock


WORKER_PATH = Path(__file__).with_name("runtime_worker.py")
definition = importlib.util.spec_from_file_location("workbench_runtime_worker", WORKER_PATH)
worker = importlib.util.module_from_spec(definition)
sys.modules[definition.name] = worker
definition.loader.exec_module(worker)


FAKE_LAUNCHER = r'''
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time

parser = argparse.ArgumentParser()
parser.add_argument('--home', type=Path)
parser.add_argument('--node')
parser.add_argument('action')
parser.add_argument('control', type=Path)
parser.add_argument('identity', nargs='*')
args = parser.parse_args()
root = args.home.parent
control = json.loads(args.control.read_bytes())
scenario = control.get('testScenario', 'success')
with (root / 'actions.jsonl').open('a', encoding='utf-8') as output:
    output.write(json.dumps(args.action) + '\n')
print('private stdout diagnostic', flush=True)
print('private stderr diagnostic', file=sys.stderr, flush=True)

def report(status):
    return {'runId': 'run-fixture-1', 'status': status, 'reason': None,
            'head': 'accepted-snapshot', 'stopRequested': (root / 'stopped').exists(),
            'tasks': [{'key': row['key'], 'taskId': 'task-' + row['key'], 'state': 'committed',
                       'receipt': {'artifact_snapshot_ref': 'accepted-snapshot'}}
                      for row in control['spec']['tasks']],
            'prompt': 'PRIVATE_PROMPT_SENTINEL',
            'registration': {'environment': 'PRIVATE_ENV_SENTINEL'}}

if args.action == 'doctor':
    result = {'status': 'ready'}
elif args.action == 'prepare':
    args.home.mkdir()
    (root / 'prepare-started').touch()
    if scenario == 'prepare-wait':
        time.sleep(0.15)
    result = report('prepared')
elif args.action == 'run':
    if scenario in {'wait', 'ignore-stop', 'stop-failure'}:
        if scenario != 'wait':
            child = subprocess.Popen([sys.executable, '-I', '-B', '-c', 'import time; time.sleep(8)'])
            (root / 'descendant.pid').write_text(str(child.pid))
        (root / 'run-started').touch()
        until = time.monotonic() + 10
        while time.monotonic() < until:
            if scenario == 'wait' and (root / 'stopped').exists():
                break
            time.sleep(0.02)
        result = report('paused')
    else:
        (root / 'completed').touch()
        result = report('completed')
elif args.action == 'stop':
    if scenario == 'stop-failure':
        print(json.dumps({'error': 'PRIVATE_ERROR_SENTINEL'}), flush=True)
        raise SystemExit(3)
    (root / 'stopped').touch()
    result = report('paused')
elif args.action == 'report':
    result = report('completed' if (root / 'completed').exists() else 'paused')
    if scenario == 'missing-receipt':
        result['tasks'][-1]['receipt'] = None
    if scenario == 'report-paused':
        result['status'] = 'paused'
    if scenario == 'wrong-run':
        result['runId'] = 'other-run'
elif args.action == 'export':
    target = Path(args.identity[1])
    target.mkdir()
    (target / 'artifact.txt').write_bytes(b'accepted\n')
    result = {'directory': str(target), 'changes': 1}
print(json.dumps(result), flush=True)
print('trailing ordinary launcher log', flush=True)
'''


class ParsingTests(unittest.TestCase):
    def test_last_json_line_ignores_non_json_logs_and_invalid_braces(self):
        actual = worker.last_json_line([
            'startup\n', '{invalid log}\n', '{"status":"prepared"}\n',
            '  {"status":"completed","tasks":[]}\n', 'closed\n',
        ])
        self.assertEqual(actual['status'], 'completed')

    def test_missing_or_last_nonobject_json_is_not_a_report(self):
        for lines in (['ordinary output'], ['{"status":"completed"}', '[]']):
            with self.subTest(lines=lines), self.assertRaisesRegex(worker.WorkerError, 'COMMAND_JSON_MISSING'):
                worker.last_json_line(lines)

    def test_receipts_and_completed_status_are_both_required(self):
        report = {'runId': 'run-1', 'status': 'completed',
                  'tasks': [{'key': 'first', 'receipt': {}}, {'key': 'second', 'receipt': {}}]}
        self.assertTrue(worker.accepted_report(report, 'run-1', ['first', 'second']))
        cases = [dict(report, status='paused'), dict(report, runId='run-2'), dict(report, tasks=[])]
        for value in (None, False, 0, 'self-reported-success'):
            rejected = copy.deepcopy(report)
            rejected['tasks'][1]['receipt'] = value
            cases.append(rejected)
        repeated = copy.deepcopy(report)
        repeated['tasks'][1]['key'] = 'first'
        cases.append(repeated)
        for value in cases:
            with self.subTest(value=value):
                self.assertFalse(worker.accepted_report(value, 'run-1', ['first', 'second']))

    def test_report_projection_does_not_expose_prompt_or_environment(self):
        report = {'runId': 'r', 'status': 'paused', 'reason': 'private prompt text', 'tasks': [],
                  'prompt': 'PRIVATE_PROMPT', 'registration': {'environment': 'PRIVATE_ENV'}}
        value = worker.public_report(report)
        self.assertEqual(value['reason'], 'RUNTIME_REPORTED_FAILURE')
        self.assertNotIn('PRIVATE', json.dumps(value))


class CancellationTests(unittest.TestCase):
    def test_fragmented_cancel_and_eof_latch(self):
        cancel = worker.Cancellation()
        cancel.feed(b'ignored\ncan')
        self.assertFalse(cancel.is_set())
        cancel.feed(b'cel\r\n')
        cancel.feed(b'')
        self.assertTrue(cancel.is_set())
        self.assertEqual(cancel.reason, 'cancel')
        eof = worker.Cancellation()
        eof.feed(b'')
        self.assertTrue(eof.is_set())
        self.assertEqual(eof.reason, 'eof')

    def test_parent_pipe_open_is_not_eof(self):
        reader_fd, writer_fd = os.pipe()
        try:
            cancel = worker.Cancellation(worker.stdin_reader(reader_fd))
            self.assertFalse(cancel.is_set())
            os.write(writer_fd, b'cancel\n')
            self.assertTrue(cancel.is_set())
            other = worker.Cancellation(worker.stdin_reader(reader_fd))
            self.assertFalse(other.is_set())
            os.close(writer_fd)
            writer_fd = None
            self.assertTrue(other.is_set())
            self.assertEqual(other.reason, 'eof')
        finally:
            os.close(reader_fd)
            if writer_fd is not None:
                os.close(writer_fd)

    def test_unbounded_stdin_line_cancels(self):
        cancel = worker.Cancellation()
        cancel.feed(b'x' * 4097)
        self.assertEqual(cancel.reason, 'stdin_invalid')

    def test_windows_tree_stop_targets_only_live_owned_pid(self):
        process = mock.Mock(pid=12345)
        process.poll.return_value = None
        with mock.patch.object(worker.subprocess, 'run') as run:
            worker.terminate_owned(process, 0.1, windows=True)
        self.assertEqual(run.call_args.args[0], ['taskkill', '/PID', '12345', '/T', '/F'])
        process.wait.assert_called_once_with(timeout=0.1)

    def test_windows_tree_stop_never_reuses_an_exited_pid(self):
        process = mock.Mock(pid=12345)
        process.poll.return_value = 0
        with mock.patch.object(worker.subprocess, 'run') as run:
            worker.terminate_owned(process, 0.1, windows=True)
        run.assert_not_called()

    def test_failed_tree_stop_is_visible_and_does_not_kill_root_alone(self):
        process = mock.Mock(pid=12345)
        process.poll.return_value = None
        with mock.patch.object(worker.subprocess, 'run', side_effect=OSError('private error')):
            with self.assertRaisesRegex(worker.WorkerError, 'PROCESS_TREE_STOP_FAILED'):
                worker.terminate_owned(process, 0.1, windows=True)
        process.kill.assert_not_called()

    @unittest.skipIf(os.name == 'nt', 'Real POSIX process group test')
    def test_posix_fallback_settles_owned_group(self):
        process = subprocess.Popen([sys.executable, '-I', '-B', '-c', 'import time; time.sleep(10)'],
                                   start_new_session=True, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            worker.terminate_owned(process, 0.2)
            self.assertIsNotNone(process.poll())
        finally:
            if process.poll() is None:
                worker.terminate_owned(process, 0.2)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='hippocampus-workbench-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.directory = self.root / 'task'
        self.directory.mkdir()
        self.project = self.root / 'project'
        self.project.mkdir()
        self.runtime = self.root / 'runtime'
        (self.runtime / 'src/codex_memory').mkdir(parents=True)
        self.launcher = self.root / 'fake_launcher.py'
        self.launcher.write_text(FAKE_LAUNCHER, encoding='utf-8')
        self.public = worker.load_public_launcher()
        self.value = {
            'schema': 'hippocampus-harness/v2', 'python': sys.executable, 'runtime': str(self.runtime),
            'provider': {'kind': 'loopback-chat', 'origin': 'http://127.0.0.1:12345', 'model': 'offline-fixture', 'timeoutSeconds': 1},
            'window': {'policy': 'budget', 'compactionRatio': 0.8},
            'spec': {'name': 'Fixture', 'project_root': str(self.project),
                     'tasks': [{'key': 'first', 'task': {'goal': 'First goal'}},
                               {'key': 'second', 'task': {'goal': 'Second goal'}}]},
        }
        self.path = self.root / 'source-control.json'
        self.events = []

    def control(self, scenario='success'):
        self.value['testScenario'] = scenario
        self.path.write_text(json.dumps(self.value), encoding='utf-8')
        # Only Git is mocked; control inspection still calls the original frozen reader.
        with mock.patch.object(worker, 'git_head', side_effect=[self.public.PIN, 'a' * 40]):
            return worker.read_control(self.path)

    def drive(self, scenario='success', cancellation=None, emit=None):
        instance = worker.RuntimeWorker(
            self.control(scenario), self.directory, sys.executable,
            cancellation or worker.Cancellation(), emit or self.events.append,
            launcher=self.launcher, limits=worker.Limits(command=4, stop=2, settle=0.2, kill=2, poll=0.01),
        )
        self.addCleanup(instance.commands.settle)
        return instance.execute()

    def actions(self):
        path = self.directory / 'actions.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_success_uses_public_command_sequence_and_private_home(self):
        result = self.drive()
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['cancelled'])
        self.assertEqual(self.actions(), ['doctor', 'prepare', 'run', 'report', 'export'])
        self.assertEqual(result['exportDirectory'], str(self.directory / 'export'))
        self.assertTrue((self.directory / 'home').is_dir())
        self.assertEqual((self.directory / 'export/artifact.txt').read_bytes(), b'accepted\n')
        self.assertEqual((self.directory / 'runtime-control.json').read_bytes(), self.path.read_bytes())
        binding = json.loads((self.directory / 'runtime-binding.json').read_bytes())
        self.assertEqual(binding['controlSource'], str(self.path))
        self.assertEqual(binding['controlSha256'], worker.hashlib.sha256(self.path.read_bytes()).hexdigest())
        self.assertEqual(binding['dshHead'], self.public.PIN)
        self.assertEqual(len(list((self.directory / 'runtime-logs').glob('*.log'))), 10)
        self.assertEqual([event for event in self.events if event['type'] == 'prepared'],
                         [{'type': 'prepared', 'runId': 'run-fixture-1'}])
        self.assertNotIn('PRIVATE_', json.dumps(result))
        self.assertNotIn('private stdout', json.dumps(self.events))

    def test_fresh_report_overrides_success_claim_in_run_stdout(self):
        result = self.drive('report-paused')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'RUN_NOT_ACCEPTED')
        self.assertEqual(result['report']['status'], 'paused')
        self.assertNotIn('export', self.actions())

    def test_completed_without_every_receipt_does_not_export(self):
        result = self.drive('missing-receipt')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'RUN_NOT_ACCEPTED')
        self.assertFalse((self.directory / 'export').exists())

    def test_report_must_match_prepared_run(self):
        result = self.drive('wrong-run')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'REPORT_FAILED')
        self.assertIsNone(result['report'])

    def test_cancel_before_preparation_launches_nothing(self):
        cancel = worker.Cancellation()
        cancel.request()
        result = self.drive(cancellation=cancel)
        self.assertTrue(result['cancelled'])
        self.assertIsNone(result['runId'])
        self.assertIsNone(result['error'])
        self.assertEqual(self.actions(), [])
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_cancel_at_prepare_dispatch_never_starts_prepare(self):
        cancel = worker.Cancellation()

        def emit(value):
            self.events.append(value)
            if value == {'type': 'progress', 'stage': 'prepare'}:
                cancel.request()

        result = self.drive(cancellation=cancel, emit=emit)
        self.assertTrue(result['cancelled'])
        self.assertIsNone(result['runId'])
        self.assertEqual(self.actions(), ['doctor'])

    def test_eof_during_prepare_settles_identity_then_durably_stops(self):
        cancel = worker.Cancellation(lambda: b'' if (self.directory / 'prepare-started').exists() else None)
        result = self.drive('prepare-wait', cancellation=cancel)
        self.assertTrue(result['cancelled'], result)
        self.assertEqual(result['runId'], 'run-fixture-1')
        self.assertTrue(result['report']['stopRequested'])
        self.assertEqual(self.actions()[:3], ['doctor', 'prepare', 'stop'])
        self.assertNotIn('run', self.actions())
        self.assertNotIn('resume', self.actions())
        self.assertTrue((self.directory / 'runtime-prepared.json').is_file())

    def test_cancel_running_requests_durable_stop_and_waits(self):
        cancel = worker.Cancellation(lambda: b'cancel\n' if (self.directory / 'run-started').exists() else None)
        result = self.drive('wait', cancellation=cancel)
        self.assertTrue(result['cancelled'], result)
        self.assertFalse(result['ok'])
        self.assertTrue(result['report']['stopRequested'])
        self.assertIsNone(result['error'])
        self.assertEqual(self.actions().count('stop'), 1)
        self.assertNotIn('resume', self.actions())
        self.assertNotIn('export', self.actions())

    def test_uncooperative_owned_process_tree_is_bounded(self):
        cancel = worker.Cancellation(lambda: b'' if (self.directory / 'run-started').exists() else None)
        start = time.monotonic()
        result = self.drive('ignore-stop', cancellation=cancel)
        self.assertLess(time.monotonic() - start, 7)
        self.assertTrue(result['cancelled'], result)
        self.assertTrue(result['report']['stopRequested'])
        self.assertIsNone(result['error'])
        self.assert_descendant_exited()

    def assert_descendant_exited(self):
        pid = int((self.directory / 'descendant.pid').read_text())
        if os.name == 'nt':
            import ctypes
            from ctypes import wintypes
            kernel = ctypes.WinDLL('kernel32', use_last_error=True)
            kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel.OpenProcess.restype = wintypes.HANDLE
            kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = kernel.OpenProcess(0x00100000, False, pid)
            if handle:
                try:
                    self.assertEqual(kernel.WaitForSingleObject(handle, 1000), 0)
                finally:
                    kernel.CloseHandle(handle)
        else:
            # SIGKILL may leave a short-lived zombie for init to reap; it is settled.
            proc = Path(f'/proc/{pid}/stat')
            if proc.exists():
                self.assertEqual(proc.read_text().split()[2], 'Z')

    def test_stop_failure_stays_visible_even_after_tree_is_terminated(self):
        cancel = worker.Cancellation(lambda: b'cancel\n' if (self.directory / 'run-started').exists() else None)
        result = self.drive('stop-failure', cancellation=cancel)
        self.assertTrue(result['cancelled'], result)
        self.assertEqual(result['error'], 'DURABLE_STOP_NOT_CONFIRMED')
        self.assertFalse(result['ok'])
        self.assert_descendant_exited()

    def test_task_directory_cannot_be_reused_or_resumed(self):
        self.assertTrue(self.drive()['ok'])
        original = self.actions()
        result = self.drive()
        self.assertEqual(result['error'], 'TASK_DIRECTORY_ALREADY_USED')
        self.assertEqual(self.actions(), original)

    def test_task_directory_inside_project_is_rejected_before_launch(self):
        self.directory = self.project / 'task'
        self.directory.mkdir()
        result = self.drive()
        self.assertEqual(result['error'], 'TASK_DIRECTORY_NOT_SEPARATE')
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_inspect_is_one_sanitized_object_and_launches_nothing(self):
        self.value['spec']['name'] = '\x1b[31mName\x00\nline'
        self.value['spec']['tasks'][0]['task']['goal'] = 'a' * 2000
        self.control()
        output = io.StringIO()
        with mock.patch.object(worker, 'git_head', side_effect=[self.public.PIN, 'a' * 40]), \
                mock.patch.object(sys, 'stdout', output):
            code = worker.main(['--inspect', str(self.path)])
        self.assertEqual(code, 0)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        result = json.loads(output.getvalue())
        self.assertEqual(set(result), {'name', 'project', 'model', 'origin', 'taskCount', 'goals'})
        self.assertEqual(result['project'], str(self.project))
        self.assertEqual(result['model'], 'offline-fixture')
        self.assertEqual(result['taskCount'], 2)
        self.assertEqual(result['name'], 'Name line')
        self.assertEqual(len(result['goals'][0]), 1000)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_inspect_rejects_unpinned_dsh_and_missing_project_head(self):
        self.control()
        with mock.patch.object(worker, 'git_head', return_value='b' * 40):
            with self.assertRaisesRegex(worker.WorkerError, 'DSH_REVISION_MISMATCH'):
                worker.read_control(self.path)
        with mock.patch.object(worker, 'git_head', side_effect=[self.public.PIN, worker.WorkerError('GIT_HEAD_REQUIRED')]):
            with self.assertRaisesRegex(worker.WorkerError, 'GIT_HEAD_REQUIRED'):
                worker.read_control(self.path)

    def test_desktop_declines_experimental_controls_before_dispatch(self):
        self.value["experiment"] = {"kind": "abc/v1", "arm": "A"}
        self.path.write_text(json.dumps(self.value), encoding="utf-8")
        with self.assertRaisesRegex(worker.WorkerError, "EXPERIMENT_FROZEN"):
            worker.read_control(self.path)

    def test_original_reader_rejects_credentials_and_remote_origin(self):
        for changes in ({'apiKey': 'forbidden'}, {'origin': 'https://example.invalid'}):
            provider = dict(self.value['provider'], **changes)
            self.path.write_text(json.dumps(dict(self.value, provider=provider)), encoding='utf-8')
            with mock.patch.object(worker, 'git_head') as head:
                with self.assertRaisesRegex(worker.WorkerError, 'CONTROL_INVALID'):
                    worker.read_control(self.path)
            head.assert_not_called()

    def test_cli_eof_before_validation_launches_nothing_and_is_nonzero(self):
        result = subprocess.run([sys.executable, '-I', '-B', str(WORKER_PATH), '--control',
                                 str(self.root / 'does-not-exist.json'), '--directory', str(self.directory),
                                 '--node', sys.executable], input=b'', capture_output=True, timeout=5,
                                env=worker.child_environment())
        self.assertEqual(result.returncode, 130, result.stderr)
        terminal = json.loads(result.stdout)
        self.assertTrue(terminal['cancelled'])
        self.assertFalse(terminal['ok'])
        self.assertIsNone(terminal['error'])
        self.assertEqual(result.stderr, b'')
        self.assertEqual(list(self.directory.iterdir()), [])

    def cli_process(self, scenario):
        self.control(scenario)
        # Exercise main, NDJSON and the real parent pipe. Only the launcher and
        # Git lookup are replaced; no fixture-only switch exists in the real CLI.
        script = (
            "import importlib.util, pathlib, sys\n"
            f"spec = importlib.util.spec_from_file_location('cli_worker', {str(WORKER_PATH)!r})\n"
            "module = importlib.util.module_from_spec(spec)\n"
            "sys.modules[spec.name] = module\n"
            "spec.loader.exec_module(module)\n"
            "module.git_head = lambda path: module.load_public_launcher().PIN\n"
            "original = module.RuntimeWorker\n"
            f"module.RuntimeWorker = lambda *args: original(*args, launcher=pathlib.Path({str(self.launcher)!r}), "
            "limits=module.Limits(command=4, stop=2, settle=0.2, kill=2, poll=0.01))\n"
            "raise SystemExit(module.main())\n"
        )
        process = subprocess.Popen(
            [sys.executable, '-I', '-B', '-c', script, '--control', str(self.path),
             '--directory', str(self.directory), '--node', sys.executable],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=worker.child_environment(),
        )

        def settle():
            if process.poll() is None and process.stdin is not None:
                process.stdin.close()
                process.stdin = None
            if process.poll() is None:
                process.wait(timeout=10)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream is not None:
                    stream.close()

        self.addCleanup(settle)
        return process

    def test_cli_success_keeps_stdin_open_until_terminal_exit_zero(self):
        process = self.cli_process('success')
        # Small bounded NDJSON fits the pipe. communicate() here would close stdin
        # prematurely, turning a successful run into the required EOF cancellation.
        self.assertEqual(process.wait(timeout=8), 0)
        stdout, stderr = process.communicate(timeout=2)
        events = [json.loads(line) for line in stdout.splitlines()]
        self.assertEqual(len([event for event in events if event['type'] == 'result']), 1)
        self.assertTrue(events[-1]['ok'])
        self.assertFalse(events[-1]['cancelled'])
        self.assertEqual(stderr, b'')

    def test_cli_cancel_line_then_closed_pipe_durably_stops(self):
        self.assert_cli_pipe_cancellation(send_cancel=True)

    def test_cli_parent_eof_alone_durably_stops(self):
        self.assert_cli_pipe_cancellation(send_cancel=False)

    def assert_cli_pipe_cancellation(self, *, send_cancel):
        process = self.cli_process('wait')
        deadline = time.monotonic() + 6
        while not (self.directory / 'run-started').exists():
            self.assertIsNone(process.poll(), 'worker exited before fake run started')
            self.assertLess(time.monotonic(), deadline, 'fake run did not start')
            time.sleep(0.01)
        if send_cancel:
            process.stdin.write(b'cancel\n')
            process.stdin.flush()
        process.stdin.close()
        process.stdin = None
        stdout, stderr = process.communicate(timeout=6)
        self.assertEqual(process.returncode, 130, stderr)
        events = [json.loads(line) for line in stdout.splitlines()]
        self.assertEqual(len([event for event in events if event['type'] == 'result']), 1)
        result = events[-1]
        self.assertTrue(result['cancelled'])
        self.assertFalse(result['ok'])
        self.assertTrue(result['report']['stopRequested'])
        self.assertEqual(self.actions().count('stop'), 1)
        self.assertEqual(self.actions().count('report'), 1)
        self.assertEqual(stderr, b'')

    def test_environment_never_reads_unlisted_credentials(self):
        class Environment(dict):
            def __getitem__(self, key):
                if 'KEY' in key or key == 'NODE_OPTIONS':
                    raise AssertionError('credential or injection variable read')
                return super().__getitem__(key)

        env = Environment(PATH='test-path', OPENAI_API_KEY='private', NODE_OPTIONS='private')
        with mock.patch.object(worker.os, 'environ', env):
            actual = worker.child_environment()
        self.assertEqual(actual['PATH'], 'test-path')
        self.assertNotIn('OPENAI_API_KEY', actual)
        self.assertNotIn('NODE_OPTIONS', actual)


if __name__ == '__main__':
    unittest.main()
