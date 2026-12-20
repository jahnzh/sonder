"""Whole-book sparse jobs with real decoding and a deterministic recognizer."""
import os
import json
import shutil
import sys
import tempfile
import threading
import time
import unittest
import wave
from contextlib import ExitStack
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
try:
    import numpy as np
    import rapidfuzz  # noqa: F401
    try:
        import imageio_ffmpeg
        FFMPEG = shutil.which("ffmpeg") or imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        FFMPEG = shutil.which("ffmpeg")
except ImportError:
    np = None
    FFMPEG = None

import book_job
import sparse_recognizer
from book_job import BookJobs, WorkerStages
from book_session import DiskBudget, SessionRegistry


class FakeRecognizer:
    name = "test-timed-words"

    def __init__(self, sentences, wrong=False):
        self.sentences = sentences
        self.wrong = wrong

    def recognize(self, clips, _language):
        rows = []
        for clip in clips:
            if self.wrong:
                rows.append([("completely unrelated hallucination spoken somewhere else", 0., 5.)])
                continue
            second = round(float(clip[0]) * 32768 / 200)
            index = max(0, second // 3)
            text = " ".join(s["text"] for s in self.sentences[index:index + 2])
            rows.append([(text, 0., 6.)])
        return rows


class DenseStages:
    """A minimal old dense pipeline for rollout and capability checks."""
    def __init__(self, enabled):
        self.env = {"ALIGNMENT_SPARSE_SYNC": "1" if enabled else "0"}
        self.called = False

    def encode_position(self, _key):
        return None

    def run(self, job, _session, _should_stop):
        self.called = True
        (job.folder / "result.json").write_text(json.dumps({"jobId": job.key, "engine": book_job.BOOK_ENGINE,
                                                            "outcome": "mapped", "intervals": []}))


class SparseRoutingTests(unittest.TestCase):
    def run_job(self, language, text, enabled, unavailable=False):
        with tempfile.TemporaryDirectory() as folder:
            stages = DenseStages(enabled)
            jobs = BookJobs(Path(folder) / "jobs", stages, SessionRegistry(DiskBudget(1024 * 1024)))
            request = {"jobId": "routing", "recordingId": "r", "language": language, "sparseSync": True,
                       "sentences": [{"id": "p", "text": text}],
                       "tracks": [{"id": "t", "audio": "/unused", "duration": 10}]}
            with mock.patch("sparse_job.run", side_effect=sparse_recognizer.SparseUnavailable("missing model")) as run:
                jobs.start(request)
                until = time.monotonic() + 5
                while time.monotonic() < until:
                    status = jobs.status("routing")
                    if status["state"] in ("done", "failed"):
                        break
                    time.sleep(.01)
                self.assertEqual(run.called, enabled)
                self.assertEqual(status["state"], "failed" if unavailable else "done", status)
                if unavailable:
                    self.assertFalse(stages.called)
                    self.assertIn("disabled" if not enabled else "missing model", status["error"])
                else:
                    self.assertTrue(stages.called)
                    self.assertIn("sparseFallback", status["progress"])
                jobs.shutdown()

    def test_disabled_or_unavailable_sparse_english_uses_dense(self):
        text = "The rabbit was in the garden and she said that he had the key to the door. " * 5
        self.run_job("eng", text, False)
        self.run_job("eng", text, True)

    def test_unavailable_german_fails_for_host_failover_instead_of_english_dense(self):
        text = "Der Mann war in der Stadt und die Frau hatte das Buch, das sie nicht lesen konnte. " * 5
        self.run_job("eng", text, False, unavailable=True)
        self.run_job("deu", text, True, unavailable=True)

    def test_unsupported_language_never_uses_an_english_model(self):
        with tempfile.TemporaryDirectory() as folder:
            stages = DenseStages(True)
            jobs = BookJobs(Path(folder) / "jobs", stages, SessionRegistry(DiskBudget(1024 * 1024)))
            jobs.start({"jobId": "unsupported", "recordingId": "r", "language": "spa", "sparseSync": True,
                        "sentences": [{"id": "p", "text": "Una historia de aventuras en la casa."}],
                        "tracks": [{"id": "t", "audio": "/unused", "duration": 10}]})
            limit = time.monotonic() + 5
            while time.monotonic() < limit and jobs.status("unsupported")["state"] not in ("done", "failed"):
                time.sleep(.01)
            self.assertEqual(jobs.result("unsupported")["outcome"], "language_not_supported")
            self.assertFalse(stages.called)
            jobs.shutdown()

    def test_japanese_job_stops_before_sparse_recognition(self):
        with tempfile.TemporaryDirectory() as folder:
            stages = DenseStages(True)
            jobs = BookJobs(Path(folder) / "jobs", stages, SessionRegistry(DiskBudget(1024 * 1024)))
            japanese = "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。" * 8
            with mock.patch("sparse_job.run") as sparse:
                jobs.start({"jobId": "japanese", "recordingId": "r", "language": "ja", "sparseSync": True,
                            "sentences": [{"id": "p", "text": japanese}],
                            "tracks": [{"id": "t", "audio": "/unused", "duration": 10}]})
                limit = time.monotonic() + 5
                while time.monotonic() < limit and jobs.status("japanese")["state"] not in ("done", "failed"):
                    time.sleep(.01)
                self.assertEqual(jobs.status("japanese")["state"], "done")
                self.assertEqual(jobs.result("japanese")["outcome"], "language_not_supported")
                sparse.assert_not_called()
            self.assertFalse(stages.called)
            jobs.shutdown()


@unittest.skipUnless(np is not None and FFMPEG, "numpy, rapidfuzz and ffmpeg are required")
class SparseJobTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        (bin_dir / "ffmpeg").symlink_to(FFMPEG)
        if not shutil.which("ffprobe"):
            probe = bin_dir / "ffprobe"
            probe.write_text("#!/bin/sh\nexit 1\n")
            probe.chmod(0o755)
        self.path = mock.patch.dict(os.environ, {"PATH": str(bin_dir) + os.pathsep + os.environ.get("PATH", "")})
        self.path.start()
        self.audio = self.root / "audio.wav"
        samples = np.repeat(np.arange(120, dtype=np.int16) * 200, 16000).astype("<i2")
        with wave.open(str(self.audio), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(16000)
            out.writeframes(samples.tobytes())

    def tearDown(self):
        self.path.stop()
        self.tmp.cleanup()

    def short_audio(self):
        """A cancellation only needs one clip, so do not decode the 120 s fixture first."""
        path = self.root / "short.wav"
        with wave.open(str(path), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(16000)
            out.writeframes(b"\0" * (12 * 16000 * 2))
        return path

    def run_book(self, language, sentences, wrong=False, device="cpu", loader=None, cpu=None):
        stages = WorkerStages(self.root / "media", lambda: None, device=device, cpu=cpu,
                              env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / ("jobs-" + language), stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "job-1", "recordingId": "r1", "audioFingerprint": "one", "language": language,
                   "sparseSync": True, "sentences": sentences,
                   "tracks": [{"id": "t1", "audio": str(self.audio), "duration": 120.}]}
        recognizer = mock.patch.object(sparse_recognizer, "recognizer", side_effect=loader) if loader else \
            mock.patch.object(sparse_recognizer, "recognizer", return_value=FakeRecognizer(sentences, wrong))
        with recognizer:
            jobs.start(request)
            limit = time.monotonic() + 20
            while time.monotonic() < limit:
                status = jobs.status("job-1")
                if status["state"] in ("done", "failed", "cancelled"):
                    break
                time.sleep(.02)
            self.assertEqual(status["state"], "done", status)
            result = jobs.result("job-1")
        jobs.shutdown()
        return result

    def test_english_german_and_mandarin_produce_reader_intervals(self):
        examples = {
            "eng": "The traveller remembers the extraordinary journey number",
            "deu": "Der Wanderer erinnert sich an die außergewöhnliche Reise Nummer",
            "zho": "今天早晨我们一起走过古老的街道看见故事编号",
        }
        for language, prefix in examples.items():
            with self.subTest(language=language):
                sentences = [{"id": f"p{i}", "section": 0, "text": f"{prefix} {i:05d}."} for i in range(40)]
                result = self.run_book(language, sentences)
                self.assertEqual(result["outcome"], "mapped", result["stats"])
                self.assertGreater(result["mapped"], 5)
                self.assertEqual(result["stats"]["language"], {"eng": "en", "deu": "de", "zho": "zh"}[language])
                self.assertTrue(all(row["trackId"] == "t1" and 0 <= row["start"] < row["end"] <= 120
                                    for row in result["intervals"]))
                self.assertLess(result["stats"]["recognizedSeconds"], result["stats"]["audioSeconds"])

    def test_unrelated_narration_returns_mismatch_without_intervals(self):
        sentences = [{"id": f"p{i}", "text": f"The traveller remembers an extraordinary journey number {i:05d}."}
                     for i in range(40)]
        result = self.run_book("eng", sentences, wrong=True)
        self.assertEqual(result["outcome"], "text_mismatch")
        self.assertEqual(result["intervals"], [])

    def test_text_matching_releases_the_device_queue_between_batches(self):
        import sparse_text
        from book_encode import encode_queue
        original = sparse_text.TextIndex.locate

        def locate(index, *args):
            self.assertIsNone(encode_queue("cpu").holder)
            return original(index, *args)

        sentences = [{"id": f"p{i}", "text": f"The traveller remembers an extraordinary journey number {i:05d}."}
                     for i in range(40)]
        with mock.patch.object(sparse_text.TextIndex, "locate", locate):
            self.assertEqual(self.run_book("eng", sentences)["outcome"], "mapped")

    def test_index_and_matching_claim_cpu_cores(self):
        import sparse_text
        from cpu_share import CpuShare
        cpu = CpuShare(cores=4)
        observed = set()

        def checked(name, original):
            def call(*args, **kwargs):
                self.assertGreater(cpu.claimed(), 0, name)
                observed.add(name)
                return original(*args, **kwargs)
            return call

        sentences = [{"id": f"p{i}", "text": f"The traveller remembers an extraordinary journey number {i:05d}."}
                     for i in range(40)]
        with ExitStack() as patches:
            for owner, name in [(sparse_text.TextIndex, "__init__"), (sparse_text.TextIndex, "locate"),
                                (sparse_text, "speech_clock"), (sparse_text, "increasing_anchors"),
                                (sparse_text, "intervals")]:
                patches.enter_context(mock.patch.object(owner, name, checked(name, getattr(owner, name))))
            self.assertEqual(self.run_book("eng", sentences, cpu=cpu)["outcome"], "mapped")
        self.assertEqual(observed, {"__init__", "locate", "speech_clock", "increasing_anchors", "intervals"})
        self.assertEqual(cpu.claimed(), 0)

    def test_cuda_inference_failure_restarts_the_whole_map_on_cpu(self):
        class GpuFails(FakeRecognizer):
            name = "gpu"
            device = "cuda"

            def __init__(self, sentences):
                super().__init__(sentences[3:])  # a distinct, wrong partial chain
                self.calls = 0

            def recognize(self, clips, language):
                self.calls += 1
                if self.calls == 2:
                    raise RuntimeError("CUDA inference failure")
                return super().recognize(clips, language)

        prefixes = {"eng": "The traveller remembers the extraordinary journey number",
                    "deu": "Der Wanderer erinnert sich an die außergewöhnliche Reise Nummer",
                    "zho": "今天早晨我们一起走过古老的街道看见故事编号"}
        for language, prefix in prefixes.items():
            with self.subTest(language=language):
                sentences = [{"id": f"p{i}", "section": 0, "text": f"{prefix} {i:05d}."} for i in range(40)]
                baseline = self.run_book(language, sentences)
                gpu, cpu = GpuFails(sentences), FakeRecognizer(sentences)
                cpu.device, cpu.name = "cpu", "cpu-whisper"
                loads = []

                def load(_language, device, _folder, _env):
                    loads.append(device)
                    return gpu if device == "cuda" else cpu

                result = self.run_book(language, sentences, device="cuda", loader=load)
                self.assertEqual(loads, ["cuda", "cpu"])
                self.assertEqual(result["stats"]["model"], "cpu-whisper")
                self.assertEqual(result["intervals"], baseline["intervals"])
                for key in ("clips", "located", "candidateClips", "retries", "recognizedSeconds"):
                    self.assertEqual(result["stats"][key], baseline["stats"][key], key)

    def test_unavailable_or_failed_cpu_fallback_runs_dense_only_for_english(self):
        class Failing:
            def __init__(self, device):
                self.device, self.name = device, device + "-recognizer"

            def recognize(self, _clips, _language):
                raise RuntimeError(self.device + " inference failed")

        class DenseFallbackStages(WorkerStages):
            called = False
            remaining = None
            had_result = None

            def run(self, job, session, should_stop):
                self.called = True
                self.remaining = list((job.folder / "tracks").glob("*.pcm"))
                self.had_result = (job.folder / "result.json").exists()
                book_job.write_reserved(job, session, job.folder / "result.json",
                                        {"jobId": job.key, "engine": self.engine, "outcome": "mapped",
                                         "intervals": [{"paragraphId": "dense-only"}]}, should_stop)

        for language, cpu_missing in [("eng", True), ("eng", False), ("deu", True), ("deu", False)]:
            with self.subTest(language=language, cpu_missing=cpu_missing):
                text = ("The rabbit was in the garden and she said that he had the key to the door. " if language == "eng"
                        else "Der Mann war in der Stadt und die Frau hatte das Buch, das sie nicht lesen konnte. ") * 8
                sentences = [{"id": f"p{i}", "text": text + str(i)} for i in range(10)]
                stages = DenseFallbackStages(self.root / "media", lambda: None, device="cuda",
                                             env={"ALIGNMENT_SPARSE_SYNC": "1"})
                jobs = BookJobs(self.root / f"fallback-{language}-{cpu_missing}", stages,
                                SessionRegistry(DiskBudget(128 * 1024 * 1024)))
                request = {"jobId": "fallback", "recordingId": "r", "language": language, "sparseSync": True,
                           "sentences": sentences,
                           "tracks": [{"id": "t", "audio": str(self.audio), "duration": 120.}]}
                loads = []

                def load(_language, device, _folder, _env):
                    loads.append(device)
                    if device == "cpu" and cpu_missing:
                        raise sparse_recognizer.SparseUnavailable("CPU model missing")
                    return Failing(device)

                with mock.patch.object(sparse_recognizer, "recognizer", side_effect=load):
                    jobs.start(request)
                    limit = time.monotonic() + 20
                    while time.monotonic() < limit:
                        status = jobs.status("fallback")
                        if status["state"] in ("done", "failed"):
                            break
                        time.sleep(.02)
                    self.assertEqual(loads, ["cuda", "cpu"])
                    if language == "eng":
                        self.assertEqual(status["state"], "done", status)
                        self.assertTrue(stages.called)
                        self.assertEqual(stages.remaining, [])
                        self.assertFalse(stages.had_result)
                        self.assertEqual(jobs.result("fallback")["intervals"], [{"paragraphId": "dense-only"}])
                    else:
                        self.assertEqual(status["state"], "failed", status)
                        self.assertFalse(stages.called)
                        self.assertIn("CPU fallback", status["error"])
                jobs.shutdown()

    def test_cancellation_between_track_identities_prevents_the_next_hash(self):
        stages = WorkerStages(self.root / "media", lambda: None, device="cpu", env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / "identity-cancel", stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "identity", "recordingId": "r", "language": "eng", "sparseSync": True,
                   "sentences": [{"id": "p", "text": "The rabbit and the girl were in the garden." * 5}],
                   "tracks": [{"id": str(i), "audio": str(self.audio), "duration": 120.} for i in range(3)]}
        seen = []

        def identity(_session, index, _track):
            seen.append(index)
            jobs._jobs["identity"].stop.set()

        with mock.patch.object(sparse_recognizer, "recognizer", return_value=FakeRecognizer([])), \
             mock.patch.object(stages, "track_identity", side_effect=identity), \
             mock.patch("book_audio.plan_tracks") as plan:
            jobs.start(request)
            limit = time.monotonic() + 5
            while time.monotonic() < limit and jobs.status("identity")["state"] not in ("cancelled", "failed"):
                time.sleep(.01)
            self.assertEqual(jobs.status("identity")["state"], "cancelled")
            self.assertEqual(seen, [0])
            plan.assert_not_called()
        jobs.shutdown()

    def test_cancelled_cuda_failure_does_not_start_cpu_fallback(self):
        entered, release = threading.Event(), threading.Event()

        class BlockingFailure:
            name, device = "gpu", "cuda"

            def recognize(self, _clips, _language):
                entered.set()
                release.wait(5)
                raise RuntimeError("CUDA failed while cancelled")

        stages = WorkerStages(self.root / "media", lambda: None, device="cuda", env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / "cuda-cancel", stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "cancel-gpu", "recordingId": "r", "language": "eng", "sparseSync": True,
                   "sentences": [{"id": "p", "text": "The rabbit and the girl were in the garden." * 5}],
                   "tracks": [{"id": "t", "audio": str(self.short_audio()), "duration": 12.}]}
        loads = []

        def load(_language, device, _folder, _env):
            loads.append(device)
            return BlockingFailure()

        with mock.patch.object(sparse_recognizer, "recognizer", side_effect=load):
            jobs.start(request)
            self.assertTrue(entered.wait(10))
            answer = []
            thread = threading.Thread(target=lambda: answer.append(jobs.cancel("cancel-gpu")))
            thread.start()
            limit = time.monotonic() + 5
            while time.monotonic() < limit and not jobs._jobs["cancel-gpu"].stop.is_set():
                time.sleep(.01)
            release.set()
            thread.join(10)
            self.assertFalse(thread.is_alive())
            self.assertEqual(answer[0]["state"], "cancelled")
            self.assertEqual(loads, ["cuda"])
            self.assertEqual(jobs.registry.budget.reserved(), 0)
        jobs.shutdown()

    def test_cancelled_model_load_failure_does_not_start_dense_fallback(self):
        entered, release = threading.Event(), threading.Event()
        stages = WorkerStages(self.root / "media", lambda: None, device="cuda", env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / "load-cancel", stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "cancel-load", "recordingId": "r", "language": "eng", "sparseSync": True,
                   "sentences": [{"id": "p", "text": "The rabbit and the girl were in the garden." * 5}],
                   "tracks": [{"id": "t", "audio": str(self.short_audio()), "duration": 12.}]}

        def load(*_args):
            entered.set()
            release.wait(5)
            raise sparse_recognizer.SparseUnavailable("model unavailable")

        with mock.patch.object(sparse_recognizer, "recognizer", side_effect=load), \
             mock.patch.object(stages, "run") as dense:
            jobs.start(request)
            self.assertTrue(entered.wait(10))
            answer = []
            thread = threading.Thread(target=lambda: answer.append(jobs.cancel("cancel-load")))
            thread.start()
            limit = time.monotonic() + 5
            while time.monotonic() < limit and not jobs._jobs["cancel-load"].stop.is_set():
                time.sleep(.01)
            release.set()
            thread.join(10)
            self.assertFalse(thread.is_alive())
            self.assertEqual(answer[0]["state"], "cancelled")
            dense.assert_not_called()
            self.assertEqual(jobs.registry.budget.reserved(), 0)
        jobs.shutdown()

    def test_digest_keeps_old_identity_but_distinguishes_sparse_requests(self):
        request = {"recordingId": "r", "language": "eng", "sentences": [], "tracks": []}
        self.assertEqual(book_job.request_digest(request), book_job.request_digest({**request, "sparseSync": None}))
        self.assertNotEqual(book_job.request_digest(request), book_job.request_digest({**request, "sparseSync": True}))

    def test_cancel_during_recognition_stops_and_releases_the_job(self):
        entered, release = threading.Event(), threading.Event()

        class Blocking(FakeRecognizer):
            def recognize(self, clips, language):
                entered.set()
                release.wait(5)
                return super().recognize(clips, language)

        sentences = [{"id": f"p{i}", "text": f"The traveller remembers the extraordinary journey {i:05d}."}
                     for i in range(40)]
        stages = WorkerStages(self.root / "media", lambda: None, device="cpu", env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / "jobs-cancel", stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "cancel", "recordingId": "r", "language": "eng", "sparseSync": True,
                   "sentences": sentences, "tracks": [{"id": "t", "audio": str(self.short_audio()), "duration": 12.}]}
        with mock.patch.object(sparse_recognizer, "recognizer", return_value=Blocking(sentences)):
            jobs.start(request)
            self.assertTrue(entered.wait(10))
            answer = []
            thread = threading.Thread(target=lambda: answer.append(jobs.cancel("cancel")))
            thread.start()
            limit = time.monotonic() + 5
            while time.monotonic() < limit and not jobs._jobs["cancel"].stop.is_set():
                time.sleep(.01)
            release.set()
            thread.join(10)
            self.assertFalse(thread.is_alive())
            self.assertEqual(answer[0]["state"], "cancelled")
            self.assertEqual(jobs.registry.budget.reserved(), 0)
        jobs.shutdown()


if __name__ == "__main__":
    unittest.main()
