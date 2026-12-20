"""Whole-book sparse jobs with real decoding and a deterministic recognizer."""
import os
import shutil
import sys
import tempfile
import time
import unittest
import wave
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

    def run_book(self, language, sentences, wrong=False):
        stages = WorkerStages(self.root / "media", lambda: None, device="cpu", env={"ALIGNMENT_SPARSE_SYNC": "1"})
        jobs = BookJobs(self.root / ("jobs-" + language), stages, SessionRegistry(DiskBudget(128 * 1024 * 1024)))
        request = {"jobId": "job-1", "recordingId": "r1", "audioFingerprint": "one", "language": language,
                   "sparseSync": True, "sentences": sentences,
                   "tracks": [{"id": "t1", "audio": str(self.audio), "duration": 120.}]}
        with mock.patch.object(sparse_recognizer, "recognizer", return_value=FakeRecognizer(sentences, wrong)):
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

    def test_digest_keeps_old_identity_but_distinguishes_sparse_requests(self):
        request = {"recordingId": "r", "language": "eng", "sentences": [], "tracks": []}
        self.assertEqual(book_job.request_digest(request), book_job.request_digest({**request, "sparseSync": None}))
        self.assertNotEqual(book_job.request_digest(request), book_job.request_digest({**request, "sparseSync": True}))


if __name__ == "__main__":
    unittest.main()
