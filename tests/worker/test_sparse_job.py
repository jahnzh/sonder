"""Whole-book sparse jobs with real decoding and a deterministic recognizer."""
import os
import json
import random
import shutil
import string
import sys
import tempfile
import threading
import time
import unittest
import wave
import weakref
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
    if os.environ.get("SONDER_WORKER_PYTHON"):
        raise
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
    def test_whisper_threads_are_opt_in_and_bounded_by_physical_cores(self):
        key = "ALIGNMENT_SPARSE_WHISPER_CPU_THREADS"
        with mock.patch("cpu_share.physical_cores", return_value=6):
            for value in (None, "bad", "-1", "0", ""):
                self.assertEqual(sparse_recognizer.whisper_cpu_threads({key: value}), 2)
            self.assertEqual(sparse_recognizer.whisper_cpu_threads({key: "1"}), 1)
            self.assertEqual(sparse_recognizer.whisper_cpu_threads({key: "10"}), 6)

    def test_cpu_whisper_threads_are_part_of_the_resident_key_and_cuda_keeps_its_default(self):
        env = {"ALIGNMENT_SPARSE_WHISPER_MODEL": ".", "ALIGNMENT_SPARSE_WHISPER_CPU_THREADS": "6"}
        backend = mock.Mock()
        with mock.patch.dict(sys.modules, {"faster_whisper": backend, "rapidfuzz": mock.Mock()}), \
                mock.patch.object(sparse_recognizer, "_residents", {}), \
                mock.patch("cpu_share.physical_cores", return_value=10):
            gpu = sparse_recognizer.recognizer("zh", "cuda", ".", env)
            cpu = sparse_recognizer.recognizer("en", "cpu", ".", env)
            self.assertIs(cpu, sparse_recognizer.recognizer("de", "cpu", ".", env))
            del env["ALIGNMENT_SPARSE_WHISPER_CPU_THREADS"]
            default = sparse_recognizer.recognizer("en", "cpu", ".", env)
            self.assertEqual([gpu.cpu_threads, cpu.cpu_threads, default.cpu_threads], [2, 6, 2])
            self.assertEqual([call.kwargs["cpu_threads"] for call in backend.WhisperModel.call_args_list], [2, 6, 2])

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


@unittest.skipUnless((np is not None and FFMPEG) or os.environ.get("SONDER_WORKER_PYTHON"),
                     "numpy, rapidfuzz and ffmpeg are required")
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

    def speech_audio(self):
        """A loud, steadily active signal that still identifies each clip's second."""
        path = self.root / "speech.wav"
        samples = np.repeat(10000 + np.arange(120, dtype=np.int16) * 50, 16000).astype("<i2")
        with wave.open(str(path), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(16000)
            out.writeframes(samples.tobytes())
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

    def test_uncertain_bridge_is_retried_once_and_only_matching_midpoint_recovers_it(self):
        self.audio = self.speech_audio()
        letters = random.Random(42).choices(string.ascii_lowercase, k=400)
        text = "".join(letters)
        sentences = [{"id": f"p{i}", "text": text[i * 20:(i + 1) * 20]} for i in range(20)]

        class Midpoint:
            name, device = "midpoint", "cpu"

            def __init__(self, answer, timing):
                self.answer = answer
                self.timing = timing
                self.starts = []

            def recognize(self, clips, _language):
                rows = []
                for clip in clips:
                    second = round((float(clip[0]) * 32768 - 10000) / 50)
                    self.starts.append(second)
                    start, end = 0., 6.
                    if second == 0:
                        heard = text[20:80]
                    elif second == 15:
                        heard = text[233:293]
                    elif 6 < second < 15:
                        heard = self.answer
                        start, end = self.timing
                    else:
                        heard = ""
                    rows.append([(heard, start, end)] if heard else [])
                return rows

        def attempt(answer, timing=(0., 6.)):
            model = Midpoint(answer, timing)
            result = self.run_book("eng", sentences, loader=lambda *_: model)
            self.assertEqual(len([t for t in model.starts if 6 < t < 15]), 1)
            return result

        missing = attempt("")
        mismatch = attempt("unrelated narration from a completely different edition")
        self.assertEqual(mismatch["intervals"], missing["intervals"])
        crossed = attempt(text[320:380])  # real text outside the two endpoints is unsafe
        out_of_clip = attempt(text[104:210], timing=(-1., 6.))
        supported = attempt(text[104:210])
        self.assertEqual(crossed["intervals"], missing["intervals"])
        self.assertEqual(out_of_clip["intervals"], missing["intervals"])
        baseline = {row["paragraphId"] for row in missing["intervals"]}
        recovered = {row["paragraphId"] for row in supported["intervals"]}
        self.assertFalse({"p5", "p6", "p7", "p8", "p9", "p10"} & baseline)
        self.assertTrue({"p5", "p6", "p7", "p8", "p9", "p10"}.issubset(recovered), (baseline, recovered))
        self.assertNotIn("p0", recovered)  # no extrapolation before the first anchor
        self.assertNotIn("p19", recovered)  # nor beyond the last one
        self.assertEqual(supported["stats"]["recognizedSeconds"], missing["stats"]["recognizedSeconds"])
        self.assertLess(supported["stats"]["recognizedSeconds"], supported["stats"]["audioSeconds"])

    def test_midpoint_after_an_edition_omission_does_not_fill_the_omission(self):
        self.audio = self.speech_audio()
        text = "".join(random.Random(17).choices(string.ascii_lowercase, k=800))
        sentences = [{"id": f"p{i}", "text": text[i * 10:(i + 1) * 10]} for i in range(80)]

        class Omitted:
            name, device = "omitted", "cpu"

            def recognize(self, clips, _language):
                rows = []
                for clip in clips:
                    second = round((float(clip[0]) * 32768 - 10000) / 50)
                    heard = text[:60] if second == 0 else text[685:745] if second == 30 else \
                        text[620:680] if 6 < second < 15 else ""
                    rows.append([(heard, 0., 6.)] if heard else [])
                return rows

        result = self.run_book("eng", sentences, loader=lambda *_: Omitted())
        ids = {row["paragraphId"] for row in result["intervals"]}
        self.assertTrue({"p1", "p2", "p69", "p70"}.issubset(ids))
        self.assertFalse(ids & {f"p{i}" for i in range(10, 55)})

    def test_refinement_scales_only_with_reliable_pairs_and_has_a_hard_cap(self):
        import sparse_job
        self.assertEqual([sparse_job.refinement_budget(n) for n in (0, 1, 2, 3, 2406, 100000)],
                         [0, 0, 1, 1, 1203, 2048])
        axis = np.arange(0, 6000, .02)
        anchors = [[(i * 300, i * 30.), (i * 300 + 20, i * 30. + 4.)] for i in range(180)]
        timeline = [{"offset": 0., "duration": 6000.}]
        probes = sparse_job.refinement_clips(anchors, timeline, "en", (axis, axis),
                                             sparse_job.refinement_budget(len(anchors)), lambda: None)
        self.assertEqual(len(probes), 90)
        self.assertEqual(len({gap for gap, _, _ in probes}), 90)
        self.assertEqual(probes, sorted(probes))

    def test_prioritize_sentence_gaps_before_long_edition_discontinuities(self):
        import sparse_job
        axis = np.arange(0, 160, .02)
        anchors = [[(p, t), (p + 20, t + 4.)] for p, t in [(0, 0.), (300, 30.), (600, 60.), (6000, 150.)]]
        ranges = [(p, p + 40) for p in [0, 100, *range(320, 6000, 40)]]
        timeline = [{"offset": 0., "duration": 160.}]
        probes = sparse_job.refinement_clips(anchors, timeline, "en", (axis, axis), 1, lambda: None,
                                             ranges=ranges)
        self.assertEqual([gap for gap, _, _ in probes], [1])

    def test_midpoint_selection_is_bounded_and_skips_supported_bridges(self):
        import sparse_job
        axis = np.arange(0, 700, .02)
        timeline = [{"offset": 0., "duration": 700.}]
        anchors = [[(i * 300, i * 30.), (i * 300 + 20, i * 30. + 4.)] for i in range(20)]
        probes = sparse_job.refinement_clips(anchors, timeline, "en", (axis, axis), 3, lambda: None)
        self.assertEqual(len(probes), 3)
        self.assertGreater(probes[-1][0] - probes[0][0], 8)
        supported = [[(0, 0.), (40, 4.)], [(300, 30.), (340, 34.)]]
        self.assertEqual(sparse_job.refinement_clips(supported, timeline, "en", (axis, axis), 3, lambda: None), [])
        tracks = [{"offset": 0., "duration": 30.}, {"offset": 30., "duration": 30.}]
        cross_track = [[(0, 0.), (60, 6.)], [(900, 55.), (960, 59.)]]
        [(gap, track, at)] = sparse_job.refinement_clips(cross_track, tracks, "en", (axis, axis), 1, lambda: None)
        self.assertEqual(gap, 0)
        self.assertGreaterEqual(at, 0.)
        self.assertLessEqual(at + 6., tracks[track]["duration"])

    def test_cuda_failure_in_midpoint_discards_the_whole_pass(self):
        self.audio = self.speech_audio()
        text = "".join(random.Random(42).choices(string.ascii_lowercase, k=400))
        sentences = [{"id": f"p{i}", "text": text[i * 20:(i + 1) * 20]} for i in range(20)]

        class Recognizer:
            def __init__(self, device):
                self.device, self.name, self.failed = device, device, False

            def recognize(self, clips, _language):
                rows = []
                for clip in clips:
                    second = round((float(clip[0]) * 32768 - 10000) / 50)
                    if 6 < second < 15 and self.device == "cuda":
                        self.failed = True
                        raise RuntimeError("CUDA midpoint failed")
                    heard = text[20:80] if second == 0 else text[233:293] if second == 15 else \
                        text[104:210] if 6 < second < 15 else ""
                    rows.append([(heard, 0., 6.)] if heard else [])
                return rows

        baseline = self.run_book("eng", sentences, loader=lambda *_: Recognizer("cpu"))
        gpu, cpu, loads = Recognizer("cuda"), Recognizer("cpu"), []

        def load(_language, device, _folder, _env):
            loads.append(device)
            return gpu if device == "cuda" else cpu

        result = self.run_book("eng", sentences, device="cuda", loader=load)
        self.assertTrue(gpu.failed)
        self.assertEqual(loads, ["cuda", "cpu"])
        self.assertEqual(result["intervals"], baseline["intervals"])
        for key in ("clips", "located", "candidateClips", "retries", "recognizedSeconds"):
            self.assertEqual(result["stats"][key], baseline["stats"][key], key)

    def test_cancel_during_midpoint_does_not_start_cpu_fallback(self):
        self.audio = self.speech_audio()
        text = "".join(random.Random(42).choices(string.ascii_lowercase, k=400))
        sentences = [{"id": f"p{i}", "text": text[i * 20:(i + 1) * 20]} for i in range(20)]
        entered, release, loads = threading.Event(), threading.Event(), []

        class Blocking:
            name, device = "cuda", "cuda"

            def recognize(self, clips, _language):
                rows = []
                for clip in clips:
                    second = round((float(clip[0]) * 32768 - 10000) / 50)
                    if 6 < second < 15:
                        entered.set()
                        release.wait(5)
                        raise RuntimeError("cancelled during midpoint")
                    heard = text[20:80] if second == 0 else text[233:293] if second == 15 else ""
                    rows.append([(heard, 0., 6.)] if heard else [])
                return rows

        stages = WorkerStages(self.root / "media", lambda: None, device="cuda", env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / "midpoint-cancel", stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "midpoint-cancel", "recordingId": "r", "language": "eng", "sparseSync": True,
                   "sentences": sentences, "tracks": [{"id": "t", "audio": str(self.audio), "duration": 120.}]}

        def load(_language, device, _folder, _env):
            loads.append(device)
            return Blocking()

        with mock.patch.object(sparse_recognizer, "recognizer", side_effect=load):
            jobs.start(request)
            self.assertTrue(entered.wait(10))
            answer = []
            thread = threading.Thread(target=lambda: answer.append(jobs.cancel("midpoint-cancel")))
            thread.start()
            limit = time.monotonic() + 5
            while time.monotonic() < limit and not jobs._jobs["midpoint-cancel"].stop.is_set():
                time.sleep(.01)
            release.set()
            thread.join(10)
            self.assertFalse(thread.is_alive())
            self.assertEqual(answer[0]["state"], "cancelled")
            self.assertEqual(loads, ["cuda"])
            self.assertEqual(jobs.registry.budget.reserved(), 0)
        jobs.shutdown()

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

    def test_cpu_recognition_claims_the_actual_inference_threads(self):
        from cpu_share import CpuShare
        cpu = CpuShare(cores=10)
        sentences = [{"id": f"p{i}", "text": f"The traveller remembers an extraordinary journey number {i:05d}."}
                     for i in range(40)]
        active = FakeRecognizer(sentences)
        active.cpu_threads = 6
        original = active.recognize
        claims = []

        def recognize(*args):
            claims.append(cpu.claimed())
            return original(*args)

        active.recognize = recognize
        self.run_book("eng", sentences, cpu=cpu, loader=lambda *args: active)
        self.assertEqual(set(claims), {6})
        self.assertEqual(cpu.claimed(), 0)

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

    def test_failed_gpu_inference_frame_is_released_before_cpu_load(self):
        class TemporaryTensor:
            pass

        references = []

        class FailingGpu:
            name, device = "gpu", "cuda"

            def recognize(self, _clips, _language):
                tensor = TemporaryTensor()
                references.append(weakref.ref(tensor))
                raise RuntimeError("CUDA inference failed")

        sentences = [{"id": f"p{i}", "text": f"The traveller remembers an extraordinary journey number {i:05d}."}
                     for i in range(40)]
        cpu = FakeRecognizer(sentences)
        cpu.device = "cpu"

        def load(_language, device, _folder, _env):
            if device == "cuda":
                return FailingGpu()
            self.assertEqual(len(references), 1)
            self.assertIsNone(references[0](), "failed inference frame still holds the GPU tensor")
            return cpu

        result = self.run_book("eng", sentences, device="cuda", loader=load)
        self.assertEqual(result["outcome"], "mapped")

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
