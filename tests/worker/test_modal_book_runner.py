import gzip
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest import mock

WORKER_DIR = Path(__file__).resolve().parents[2] / "worker" if "__file__" in globals() else Path.cwd()
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from book_job import BOOK_ENGINE, Stopped, write_reserved
from modal_book_runner import run_modal_job


class StubStages:
    """Fast deterministic stages for testing modal_book_runner without torch or ffmpeg."""

    def __init__(self, delay_s=0.0, fail=None):
        self.engine = BOOK_ENGINE
        self.delay_s = delay_s
        self.fail = fail
        self.cancelled = False

    def encode_position(self, _key):
        return None

    def run(self, job, session, should_stop):
        job.update(state="decoding")
        job.progress(tracksTotal=len(job.request["tracks"]), tracksDecoded=len(job.request["tracks"]))
        if self.delay_s:
            deadline = time.monotonic() + self.delay_s
            while time.monotonic() < deadline:
                if should_stop():
                    self.cancelled = True
                    raise Stopped()
                time.sleep(0.02)
        if should_stop():
            self.cancelled = True
            raise Stopped()
        if self.fail:
            raise RuntimeError(self.fail)
        job.update(state="aligning")
        result = {
            "jobId": job.key,
            "engine": self.engine,
            "outcome": "mapped",
            "intervals": [
                {
                    "paragraphId": s["id"],
                    "section": s["section"],
                    "trackId": job.request["tracks"][0]["id"],
                    "start": idx * 4.0,
                    "end": idx * 4.0 + 3.0,
                    "confidence": 0.85,
                }
                for idx, s in enumerate(job.request["sentences"])
            ],
            "stageTimings": {"decode": 0.1, "encode": 0.2, "align": 0.1},
            "encode": {"gpuUtilization": 80},
        }
        write_reserved(job, session, job.folder / "result.json", result, should_stop)


def sample_request(audio_path, job_id="job-modal-1"):
    return {
        "jobId": job_id,
        "recordingId": "rec-1",
        "audioFingerprint": "fp-1",
        "language": "eng",
        "sentences": [
            {"id": "p0", "section": 0, "text": "Hello world."},
            {"id": "p1", "section": 0, "text": "Second sentence."},
        ],
        "tracks": [{"id": "t0", "audio": str(audio_path), "duration": 60.0}],
    }


class ModalBookRunnerTests(unittest.TestCase):
    def test_sparse_image(self):
        """Real WAV decode and sparse mapping through the network-free runner. Fake acoustic inference only."""
        import numpy as np
        import sparse_recognizer
        from ctc_acoustic import checkpoint_path

        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "job"
            models = Path(tmp) / "models"
            weight = checkpoint_path(models / "alignment")
            weight.parent.mkdir(parents=True)
            weight.touch()
            audio = work / "audio" / "0000.wav"
            audio.parent.mkdir(parents=True)
            with wave.open(str(audio), "wb") as out:
                out.setparams((1, 2, 16000, 0, "NONE", ""))
                out.writeframes(np.repeat(np.arange(120) * 200, 16000).astype("<i2").tobytes())
            sentences = [{"id": f"p{i}", "section": 0,
                          "text": f"The traveller remembers the extraordinary journey number {i:05d}."}
                         for i in range(40)]
            request = dict(sample_request(audio), sparseSync=True, sentences=sentences)
            request["tracks"][0]["duration"] = 120
            (work / "request.json").write_text(json.dumps(request))
            (work / "start.ready").touch()

            def load(folder):
                self.assertTrue(checkpoint_path(folder).samefile(weight))
                model = mock.Mock()
                model.device.type = "cuda"
                return model

            def recognize(clips, language):
                self.assertEqual(language, "en")
                rows = []
                for clip in clips:
                    i = round(float(clip[0]) * 32768 / 200) // 3
                    rows.append([(" ".join(s["text"] for s in sentences[i:i + 2]), 0., 6.)])
                return rows

            with mock.patch.dict(os.environ, ALIGNMENT_SPARSE_SYNC="1", ALIGNMENT_CTC_DEVICE="cuda"), \
                    mock.patch.object(sparse_recognizer, "_residents", {}), \
                    mock.patch("ctc_acoustic.resident_model", side_effect=load), \
                    mock.patch.object(sparse_recognizer.EnglishCtc, "recognize", side_effect=recognize):
                code = run_modal_job(work, models, deadline_seconds=25, ack_wait_seconds=0, poll_s=.01)
            self.assertEqual(code, 0, (work / "status.json").read_text())
            result = json.loads(gzip.decompress((work / "result.json.gz").read_bytes()))
            self.assertEqual(result["stats"]["model"], "wav2vec2-base-cuda")
            self.assertTrue(result["stats"]["sparse"])
            self.assertGreater(result["stats"]["candidateClips"], 0)
            self.assertGreater(len(result["intervals"]), 5)
            for name in ("audio", "media", "request.json"):
                self.assertFalse((work / name).exists())

    def test_sparse_unavailable_never_runs_dense(self):
        from sparse_recognizer import SparseUnavailable
        for enabled in ("0", "1"):
            with tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                request = dict(sample_request(work / "audio.wav"), sparseSync=True)
                (work / "request.json").write_text(json.dumps(request))
                (work / "start.ready").touch()
                stages = StubStages()
                stages.env = {"ALIGNMENT_SPARSE_SYNC": enabled}
                with mock.patch("sparse_job.run", side_effect=SparseUnavailable("missing model")), \
                        mock.patch.object(stages, "run") as dense:
                    code = run_modal_job(work, stages_factory=lambda _: stages, ack_wait_seconds=0, poll_s=.01)
                    dense.assert_not_called()
                self.assertEqual(code, 1)
                self.assertFalse((work / "result.json.gz").exists())
                self.assertFalse((work / "request.json").exists())

    def test_happy_path_writes_gzipped_result_and_wipes_temporary_audio(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "job"
            models = Path(tmp) / "models"
            (models / "alignment" / "models").mkdir(parents=True)
            audio = work / "audio" / "0000.mp3"
            audio.parent.mkdir(parents=True)
            audio.write_bytes(b"fake-audio-bytes")
            (work / "request.json").write_text(json.dumps(sample_request(audio)), encoding="utf-8")
            (work / "start.ready").write_text("1", encoding="utf-8")

            # Assert on the test thread even if the runner finishes before the first poll.
            cleaned = threading.Event()
            def ack_when_done():
                for _ in range(200):
                    status_file = work / "status.json"
                    if status_file.exists():
                        data = json.loads(status_file.read_text(encoding="utf-8"))
                        if data.get("state") == "done":
                            if not (work / "audio").exists() and (work / "result.json.gz").is_file():
                                cleaned.set()
                            (work / "ack").write_text("1", encoding="utf-8")
                            return
                    time.sleep(0.02)

            watcher = threading.Thread(target=ack_when_done, daemon=True)
            watcher.start()

            code = run_modal_job(
                work_dir=work,
                models_root=models,
                wait_start_seconds=5,
                deadline_seconds=30,
                ack_wait_seconds=5,
                stages_factory=lambda _root: StubStages(),
                poll_s=0.05,
            )
            watcher.join(timeout=5)
            self.assertTrue(cleaned.is_set(), "done requires the result to be ready and uploaded audio removed")
            self.assertEqual(code, 0)
            result = json.loads(gzip.decompress((work / "result.json.gz").read_bytes()).decode("utf-8"))
            self.assertEqual(result["jobId"], "job-modal-1")
            self.assertEqual(result["engine"], BOOK_ENGINE)
            self.assertEqual(len(result["intervals"]), 2)
            # Temporary audio, media cache, and request.json must be removed on exit.
            self.assertFalse((work / "audio").exists())
            self.assertFalse((work / "media").exists())
            self.assertFalse((work / "request.json").exists())

    def test_audio_cleanup_failure_never_reports_done_and_retries_after_shutdown(self):
        remove = shutil.rmtree
        for mode in ("transient", "persistent", "incomplete"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                audio = work / "audio" / "0000.mp3"
                audio.parent.mkdir()
                audio.write_bytes(b"private")
                (work / "request.json").write_text(json.dumps(sample_request(audio)))
                (work / "start.ready").touch()
                attempts = []

                def cleanup(path, **kwargs):
                    if path == audio.parent:
                        attempts.append(path)
                        if mode == "incomplete":
                            return
                        if mode == "persistent" or len(attempts) == 1:
                            raise PermissionError("private file name")
                    return remove(path, **kwargs)

                from modal_book_runner import write_json
                with mock.patch("modal_book_runner.shutil.rmtree", side_effect=cleanup), \
                        mock.patch("modal_book_runner.write_json", wraps=write_json) as status:
                    code = run_modal_job(work, stages_factory=lambda _: StubStages(), poll_s=.01, ack_wait_seconds=0)
                self.assertEqual(code, 1)
                self.assertEqual(len(attempts), 2)
                self.assertNotIn("done", [call.args[1]["state"] for call in status.call_args_list])
                terminal = json.loads((work / "status.json").read_text())
                self.assertEqual(terminal["state"], "failed")
                self.assertEqual(terminal["error"], "Uploaded audio cleanup failed.")
                self.assertEqual(audio.exists(), mode != "transient")
                for name in ("media", "request.json", "result.json.gz"):
                    self.assertFalse((work / name).exists())

    def test_cancel_sentinel_stops_job_and_cleans_temp_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "job"
            audio = work / "audio" / "0000.mp3"
            audio.parent.mkdir(parents=True)
            audio.write_bytes(b"fake-audio")
            (work / "request.json").write_text(json.dumps(sample_request(audio)), encoding="utf-8")
            (work / "start.ready").write_text("1", encoding="utf-8")
            stages = StubStages(delay_s=5.0)

            def trigger_cancel():
                time.sleep(0.15)
                (work / "cancel").write_text("1", encoding="utf-8")

            threading.Thread(target=trigger_cancel, daemon=True).start()
            code = run_modal_job(
                work_dir=work,
                wait_start_seconds=5,
                deadline_seconds=30,
                ack_wait_seconds=1,
                stages_factory=lambda _root: stages,
                poll_s=0.05,
            )
            self.assertEqual(code, 0)
            status = json.loads((work / "status.json").read_text(encoding="utf-8"))
            self.assertEqual(status["state"], "cancelled")
            self.assertTrue(stages.cancelled)
            self.assertFalse((work / "audio").exists())
            self.assertFalse((work / "media").exists())

    def test_deadline_cancels_long_running_job(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "job"
            audio = work / "audio" / "0000.mp3"
            audio.parent.mkdir(parents=True)
            audio.write_bytes(b"fake-audio")
            (work / "request.json").write_text(json.dumps(sample_request(audio)), encoding="utf-8")
            (work / "start.ready").write_text("1", encoding="utf-8")
            stages = StubStages(delay_s=5.0)
            fake_now = [0.0]

            def clock():
                return fake_now[0]

            def sleep(seconds):
                fake_now[0] += max(0.25, seconds)
                time.sleep(0.02)

            code = run_modal_job(
                work_dir=work,
                wait_start_seconds=5,
                deadline_seconds=1.0,
                ack_wait_seconds=1,
                stages_factory=lambda _root: stages,
                poll_s=0.05,
                clock=clock,
                sleep=sleep,
            )
            self.assertEqual(code, 3)
            status = json.loads((work / "status.json").read_text(encoding="utf-8"))
            self.assertEqual(status["state"], "failed")
            self.assertIn("runtime limit", status["error"])
            self.assertFalse((work / "audio").exists())

    def test_wait_start_timeout_exits_cleanly(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / "job"
            fake_now = [0.0]

            def sleep(seconds):
                fake_now[0] += max(1.0, seconds)

            code = run_modal_job(
                work_dir=work,
                wait_start_seconds=2.0,
                deadline_seconds=10,
                ack_wait_seconds=1,
                poll_s=0.5,
                clock=lambda: fake_now[0],
                sleep=sleep,
            )
            self.assertEqual(code, 2)
            status = json.loads((work / "status.json").read_text(encoding="utf-8"))
            self.assertEqual(status["state"], "failed")


if __name__ == "__main__":
    unittest.main()
