"""Offline release protocol, without worker service access, accounts or device use."""
from contextlib import redirect_stderr, redirect_stdout
import copy
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT/"scripts/alignment"), str(ROOT/"worker")]
import benchmark
import modal_image
import pool
import release


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.health = dict(ready=True, revision="a"*40, busy=False, stuck=False, activeRequests=0, slots=1,
                           ctc=dict(ready=True, device="cpu", precision="float32"),
                           bookJobs=dict(ready=True, model="sew-d-tiny", jobs=0, resuming=False, stuck=[], slotsHeld=0))
        self.before = dict(target="lisa", revision="a"*40, model="sew-d-tiny", slots=1)
        self.after = dict(self.before, revision="b"*40)

    def test_malformed_busy_incompatible_and_unready_never_allow_swap(self):
        pool.healthy(self.health, **self.before)
        for key, value in (("ready", False), ("busy", True), ("stuck", True), ("activeRequests", 1),
                           ("activeRequests", False), ("slots", 2), ("revision", None),
                           ("ctc.device", "cuda"), ("ctc.precision", "float16"), ("ctc.ready", False),
                           ("bookJobs.jobs", 1), ("bookJobs.slotsHeld", 1), ("bookJobs.resuming", True),
                           ("bookJobs.stuck", ["busy"]), ("bookJobs.ready", False), ("bookJobs.model", "unknown")):
            with self.subTest(key=key):
                data = copy.deepcopy(self.health)
                fields = key.split(".")
                parent = data if len(fields) == 1 else data[fields[0]]
                parent[fields[-1]] = value
                with self.assertRaises(ValueError):
                    pool.healthy(data, **self.before)
                del parent[fields[-1]]
                with self.assertRaises(KeyError):
                    pool.healthy(data, **self.before)

    def test_proxy_failure_atomically_restores_old_directory_and_rechecks_it(self):
        cwd = Path.cwd()
        with tempfile.TemporaryDirectory() as tmp, patch.object(pool, "read_health", return_value=self.health), \
                patch.object(pool, "restart") as restart:
            try:
                os.chdir(tmp)
                for path in ("worker", "stage"):
                    Path(path).mkdir()
                    Path(path, "code").write_text(path)
                with self.assertRaises(TimeoutError):
                    pool.switch("stage", self.before, self.after, Mock(side_effect=TimeoutError))
                self.assertEqual(Path("worker/code").read_text(), "worker")
                self.assertEqual([c.args[0] for c in restart.call_args_list], [self.after, self.before])
            finally:
                os.chdir(cwd)

    def test_dry_run_and_partial_failure(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"DATA_DIR": tmp}), \
                patch.object(release, "git", return_value=b"a"*40), patch.object(release, "release") as apply, \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()) as log:
            Path(tmp, "sonder.db").touch()
            with patch.object(sys, "argv", ["release", "--target", "lisa"]):
                self.assertEqual(release.main(), 0)
                apply.assert_not_called()
                self.assertFalse(Path(tmp, "worker-releases").exists())
            apply.side_effect = [ConnectionError("credential-secret"), None, None]
            with patch.object(sys, "argv", ["release", "--target", "all", "--apply", "--revision", "HEAD"]):
                self.assertEqual(release.main(), 1)
                self.assertEqual([c.args[1] for c in apply.call_args_list], ["lisa", "wsl", "modal"])
                self.assertNotIn("credential-secret", log.getvalue())

    def test_failure_leaves_drain_and_last_good_untouched(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(release, "git", return_value=b""), \
                patch.object(release, "proxy", side_effect=TimeoutError), patch.object(release.time, "sleep"):
            root = Path(tmp)
            (root/"lisa.json").write_text("{}")
            with self.assertRaises(TimeoutError):
                release.release(root, "lisa", "a"*40, False)
            self.assertTrue((root/"lisa.drain").exists())
            self.assertEqual((root/"lisa.json").read_text(), "{}")

    def test_modal_manifest_and_synthetic_build_check_work_in_an_allowlist_only_folder(self):
        import re
        import shlex
        import subprocess
        image = Mock()
        sdk = Mock()
        sdk.Image.debian_slim.return_value = image
        for method in ("apt_install", "pip_install", "workdir", "env", "add_local_file", "run_commands"):
            getattr(image, method).return_value = image
        with patch.dict(sys.modules, {"modal": sdk}):
            modal_image.build_image(ROOT/"worker")
        env = image.env.call_args.args[0]
        self.assertEqual(env["ALIGNMENT_SPARSE_SYNC"], "1")
        self.assertEqual(env["ALIGNMENT_CTC_DEVICE"], "cuda")
        self.assertTrue(any("rapidfuzz==3.14.3" in call.args for call in image.pip_install.call_args_list))
        _, sha = modal_image.release_image(image, ROOT/"worker", "a"*40)
        self.assertEqual(len(sha), 64)
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory() as tools:
            # Fleet selects the worker venv by absolute path without activating it.
            # Make an accidental PATH lookup fail even on an activated developer shell.
            wrong_python = Path(tools, "python3")
            wrong_python.write_text("#!/bin/sh\nexit 73\n")
            wrong_python.chmod(0o755)
            child_env = {"PATH": tools + os.pathsep + os.environ["PATH"], **env}
            for name in modal_image.WORKER_FILES + modal_image.NATIVE_VITERBI_FILES:
                dest = Path(tmp, name)
                dest.parent.mkdir(exist_ok=True, parents=True)
                dest.write_bytes((ROOT/"worker"/name).read_bytes())
            for step, command in enumerate(image.run_commands.call_args.args, 1):
                command = command.replace("python3 -c", shlex.quote(sys.executable) + " -B -c", 1)
                result = subprocess.run(command, shell=True, cwd=tmp, env=child_env, capture_output=True, text=True)
                if result.returncode:
                    # Never echo the inline program, environment or raw stderr.
                    errors = re.findall(r"^(?:ModuleNotFoundError: No module named '[\w.]+'|[A-Za-z]+Error\b)",
                                        result.stderr, re.MULTILINE)
                    detail = errors[-1] if errors else "no Python exception identified"
                    self.fail(f"Modal image check step {step} exited {result.returncode}: {detail}")
            self.assertEqual(Path(tmp, "REVISION").read_text().strip(), "a"*40)
        if evidence := os.environ.get("SONDER_WORKER_RESULTS"):
            Path(evidence, "modal").write_text("passed")

    def test_modal_capability_comes_from_builder_receipt(self):
        import tarfile
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w"):
            pass
        evidence = dict(imageId="im-new", revision="b"*40, manifest="c"*64)
        with patch.dict(os.environ, {"ALIGNMENT_MODAL_WORKSPACE": "a", "ALIGNMENT_MODAL_ENVIRONMENT": "prod",
                                     "ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED": "1"}), \
                patch.object(release.subprocess, "run") as run:
            for capability in (None, "adaptive-en-v1"):
                if capability:
                    evidence["sparseSync"] = capability
                run.return_value.stdout = json.dumps(evidence).encode()
                record, _ = release.release_modal(archive.getvalue(), evidence["revision"], {}, False)
                self.assertEqual(record["current"].get("sparseSync"), capability)

    def test_modal_rollback_only_to_verified_environment(self):
        old = dict(workspace="a", environment="prod", app="sonder-alignment", protocol=1,
                   imageId="im-abc", revision="a"*40, manifest="a"*64)
        with patch.dict(os.environ, {"ALIGNMENT_MODAL_WORKSPACE": "a", "ALIGNMENT_MODAL_ENVIRONMENT": "prod",
                                     "ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED": "1"}):
            record, _ = release.release_modal(None, "", {"previous": old}, True)
            self.assertEqual(record["current"], old)
            with self.assertRaises(ValueError):
                release.release_modal(None, "", {"previous": dict(old, environment="dev")}, True)

    def test_shift_and_independent_error_have_different_denominators(self):
        def sample(ids, offset):
            rows = [dict(paragraphId=i, start=offset, end=offset+1) for i in ids]
            return dict(sentenceCount=3, wallSeconds=10, peakKiB=512, result=dict(intervals=rows))
        report = benchmark.compare(sample("ab", 2), sample("bc", 1), [["b", "start", 1], ["c", "end", 2]])
        self.assertEqual((report["gains"], report["losses"]), (1, 1))
        self.assertEqual(report["start"]["shift"]["p95"], 1)
        self.assertEqual(report["start"]["candidateError"]["p95"], 0)
        self.assertIsNone(report["end"]["candidateError"])
        self.assertEqual(report["end"]["gainsError"]["n"], 1)

    def test_loopback_release_and_rollback_preserve_host_state(self):
        import shlex
        import subprocess
        import tarfile
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            state = home/"state"
            state.mkdir()
            install = home/"sonder-ctc-worker"
            (install/"worker").mkdir(parents=True)
            live = install/"worker/REVISION"
            live.write_text("a"*40)
            (install/"env/bin").mkdir(parents=True)
            # Replace only the installed Python, systemd and health endpoints.
            (install/"env/bin/python").symlink_to("/bin/true")
            config = "ALIGNMENT_WORKER_TOKEN=secret-value\nPYTHONPATH=/private/location\nEXTRA=keep\n"
            (install/"worker.env").write_text(config)
            archive = io.BytesIO()
            with tarfile.open(fileobj=archive, mode="w") as tar:
                tar.add(ROOT/"worker/revision.py", arcname="worker/revision.py")
            popen = subprocess.Popen

            def transport(command, **kwargs):
                self.assertEqual(command[-2], "lisa")
                args = shlex.split(command[-1])
                script = args[3]
                self.assertNotIn("secret-value", script)
                args[3] = script.replace('\nif __name__ == "__main__":',
                    f'\nread_health = lambda: dict({self.health!r}, revision=Path("worker/REVISION").read_text().strip())\n'
                    'restart = lambda expected: healthy(read_health(), **expected)\nif True:')
                return popen(args, env={**os.environ, "HOME": tmp}, **kwargs)

            def acknowledge(_):
                nonce = (state/"lisa.drain").read_text()
                (state/"lisa.drain.ack").write_text(json.dumps(dict(nonce=nonce, sshTarget="lisa", workerUrl="http://localhost")))

            with patch.object(release, "git", return_value=archive.getvalue()), \
                    patch.object(release.time, "sleep", side_effect=acknowledge), \
                    patch.object(release.subprocess, "Popen", side_effect=transport), \
                    patch.object(release, "proxy", side_effect=lambda _: dict(self.health, revision=live.read_text().strip())):
                release.release(state, "lisa", "b"*40, False)
                self.assertEqual(live.read_text().strip(), "b"*40)
                self.assertFalse((state/"lisa.drain").exists())
                release.release(state, "lisa", None, True)
                self.assertEqual(live.read_text().strip(), "a"*40)
                self.assertEqual((install/"worker.env").read_text(), config)
                self.assertNotIn("secret-value", (state/"lisa.json").read_text())

    def test_failed_reverse_exchange_keeps_previous_worker_outside_temporary_cleanup(self):
        cwd = Path.cwd()
        real_exchange = pool.exchange
        with tempfile.TemporaryDirectory() as tmp, patch.object(pool, "read_health", return_value=self.health), \
                patch.object(pool, "restart", side_effect=TimeoutError):
            try:
                os.chdir(tmp)
                Path("worker").mkdir()
                Path("worker/REVISION").write_text("a"*40)
                def fail_reverse(other):
                    if Path(other, "REVISION").read_text() == "a"*40:
                        raise OSError("reverse exchange failed")
                    real_exchange(other)
                with patch.object(pool, "exchange", side_effect=fail_reverse), self.assertRaises(OSError), \
                        tempfile.TemporaryDirectory(dir=".") as stage:
                    Path(stage, "REVISION").write_text("b"*40)
                    pool.switch(stage, self.before, self.after, Mock())
                backups = list(Path(".").glob("worker.bak-*/REVISION"))
                self.assertEqual([path.read_text() for path in backups], ["a"*40])
            finally:
                os.chdir(cwd)

    def test_acknowledgements_must_match_and_be_safe_routes(self):
        nonce = "a"*32
        route = dict(nonce=nonce, sshTarget="lisa", workerUrl="https://example.org/proxy")
        self.assertIsNone(release.acknowledged_route(route, "b"*32))
        for value in [None, [], {}, dict(route, nonce=1), dict(route, sshTarget="-V"), dict(route, sshTarget=""),
                      dict(route, sshTarget="a@@b"), dict(route, workerUrl="file:///tmp/x"),
                      dict(route, workerUrl="http://user:pass@host"), dict(route, workerUrl="http:///"),
                      dict(route, workerUrl="http://example.org:99999"), dict(route, workerUrl="https://a/?token=x")]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                release.acknowledged_route(value, nonce)

    def test_truncated_ack_and_unusable_health_leave_fence(self):
        for value in [None, [], {"revision": "a"*40}, dict(self.health, slots=True),
                      dict(self.health, bookJobs=dict(self.health["bookJobs"], model="other"))]:
            with tempfile.TemporaryDirectory() as tmp, patch.object(release, "proxy", return_value=value), \
                    patch.object(release.subprocess, "Popen") as ssh:
                root = Path(tmp)
                marker = root/"lisa.drain"
                ack = root/"lisa.drain.ack"
                def acknowledge(_):
                    ack.write_text(json.dumps(dict(nonce=marker.read_text(), sshTarget="lisa",
                                                   workerUrl="https://example.org")) if ack.exists() else "{")
                with patch.object(release.time, "sleep", side_effect=acknowledge), self.assertRaises(ValueError):
                    release.release_pool(root, "lisa", "b"*40, "", b"")
                self.assertTrue(marker.exists())
                ssh.assert_not_called()

    def test_modal_rejects_mutable_or_mismatched_tags_before_sdk_access(self):
        with redirect_stderr(io.StringIO()):
            for tag in ("latest", "candidate", "b"*40):
                with self.assertRaises(SystemExit):
                    modal_image.main(["--release", "a"*40, "--image", "sonder-alignment-worker:"+tag])

    def test_invalid_json_objects_time_out_without_swapping_or_reopening(self):
        for payload in ({}, {"nonce": 42}, {"sshTarget": "lisa", "workerUrl": "https://example.org"},
                        {"nonce": "a"*32, "workerUrl": "bad", "sshTarget": None}):
            with self.subTest(payload=payload), tempfile.TemporaryDirectory() as tmp, \
                    patch.object(release.time, "sleep") as sleep, patch.object(release, "proxy") as proxy, \
                    patch.object(release.subprocess, "Popen") as ssh:
                root = Path(tmp)
                (root/"lisa.drain.ack").write_text(json.dumps(payload))
                with self.assertRaises(TimeoutError):
                    release.release_pool(root, "lisa", "b"*40, "", b"")
                self.assertEqual(sleep.call_count, 30)
                self.assertTrue((root/"lisa.drain").exists())
                proxy.assert_not_called()
                ssh.assert_not_called()
