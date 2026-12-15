"""Pipelined audio decoding and GPU CTC encoding for whole-book jobs (#1012)."""
import math
import struct
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
import book_audio
import book_encode
import book_job
from ctc_acoustic import CONTEXT, CORE, chunks

try:
    import numpy as np
    import torch
except ImportError:  # pragma: no cover - optional outside worker env
    np = torch = None

if torch is not None:
    import book_align
    from test_book_pipeline import BOOK_ENGINE, FakeModel, PipelineFixture, READY
    from book_job import BookJobs, WorkerStages
    from book_session import DiskBudget, SessionRegistry
else:
    READY, PipelineFixture = False, unittest.TestCase


def _write_wav(path, seconds, freq=220.0):
    rate = book_audio.SAMPLE_RATE
    count = int(round(seconds * rate))
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        # Deterministic varying waveform so seam-crossing mismatches show up immediately in emissions.
        samples = [int(16000 * math.sin(2 * math.pi * freq * i / rate + 0.0001 * i)) for i in range(count)]
        handle.writeframes(struct.pack(f"<{count}h", *samples))


class PolicyAndQueue(unittest.TestCase):
    def test_pipeline_policy_defaults_on_for_gpu_and_off_for_cpu(self):
        self.assertTrue(book_job.pipeline_decode_encode({}, "cuda"))
        self.assertTrue(book_job.pipeline_decode_encode({}, "cuda:0"))
        self.assertFalse(book_job.pipeline_decode_encode({}, "cpu"))
        self.assertTrue(book_job.pipeline_decode_encode({"ALIGNMENT_BOOK_PIPELINE_DECODE_ENCODE": "1"}, "cpu"))
        self.assertFalse(book_job.pipeline_decode_encode({"ALIGNMENT_BOOK_PIPELINE_DECODE_ENCODE": "0"}, "cuda"))

    def test_encode_queue_reports_waiters(self):
        queue = book_encode.EncodeQueue()
        self.assertFalse(queue.has_waiters())
        entered = threading.Event()
        with queue.hold("a"):
            self.assertFalse(queue.has_waiters())

            def waiter():
                with queue.hold("b", poll=0.01):
                    entered.set()

            thread = threading.Thread(target=waiter)
            thread.start()
            deadline = time.monotonic() + 5.0
            while not queue.has_waiters() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(queue.has_waiters())
        self.assertTrue(entered.wait(5.0))
        thread.join(5.0)
        self.assertFalse(queue.has_waiters())


class DeterministicModel:
    """Content-sensitive fake encoder: emissions depend directly on input sample values across the window."""

    def __init__(self, device="cpu", on_batch=None):
        self.torch = torch
        self.device = torch.device(device)
        self.dtype = torch.float32
        self.on_batch = on_batch
        self.calls = 0

    def model(self, wave):
        self.calls += 1
        if self.on_batch is not None:
            self.on_batch(self.calls, wave.shape)
        batch, length = wave.shape
        frames = (length - 400) // 320 + 1
        # Deterministic slice-sensitive features so any wrong seam sample produces different emissions.
        unfolded = wave[:, : frames * 320].reshape(batch, frames, 320)
        energy = unfolded.mean(dim=-1, keepdim=True)
        energy2 = (unfolded * unfolded).mean(dim=-1, keepdim=True)
        classes = torch.arange(29, dtype=torch.float32, device=wave.device).view(1, 1, 29)
        logits = energy * (classes + 1.0) - energy2 * (29.0 - classes)
        return logits, None


@unittest.skipUnless(np is not None, "numpy is needed for RangePcmReader")
class RangeReaderTests(unittest.TestCase):
    def test_range_reader_yields_exact_chunks_and_unlinks_spent_parts(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            # Three 30 s ranges (90 s total = 1,440,000 samples): crosses 20 s core + 5 s context seams!
            r_len = 30 * 16000
            total = 3 * r_len
            full = (np.arange(total, dtype=np.int32) % 30000 - 15000).astype("<i2")
            p0, p1, p2 = folder / "0.part0.pcm", folder / "0.part1.pcm", folder / "0.part2.pcm"
            full[:r_len].tofile(p0)
            full[r_len : 2 * r_len].tofile(p1)
            full[2 * r_len :].tofile(p2)

            reader = book_encode.RangePcmReader(ranges=[(0, r_len), (r_len, 2 * r_len), (2 * r_len, None)])
            # Range 1 arrives out of order before range 0 -> nothing ready yet.
            reader.add_range(1, p1, r_len)
            self.assertEqual(reader.next_windows(), [])

            # Range 0 arrives -> contiguous up to 60 s (960,000 samples); safe windows have end + 5s <= 60s.
            reader.add_range(0, p0, r_len)
            batch1 = reader.next_windows()
            self.assertGreater(len(batch1), 0)
            for _s, _e, lo, hi in batch1:
                np.testing.assert_array_equal(reader.read_slice(lo, hi), full[lo:hi])

            # After consuming batch1 (cursor >= 40 s), part0 (ends at 30 s) is > 5 s behind cursor -> unlinked!
            reader.release_before(batch1[-1][1] - CONTEXT)
            self.assertFalse(p0.exists())
            self.assertTrue(p1.exists())

            # Final range arrives -> remaining windows up to 90 s.
            reader.add_range(2, p2, r_len)
            self.assertTrue(reader.is_final)
            batch2 = reader.next_windows()
            self.assertEqual(batch1 + batch2, list(chunks(total)))
            for _s, _e, lo, hi in batch2:
                np.testing.assert_array_equal(reader.read_slice(lo, hi), full[lo:hi])

            reader.close_all()
            self.assertFalse(p1.exists())
            self.assertFalse(p2.exists())


@unittest.skipUnless(READY, "numpy, torch and ffmpeg are needed")
class PipelinedEncodeTests(unittest.TestCase):
    def test_pipelined_matches_sequential_byte_for_byte_multi_range_and_multi_track(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0 = root / "long.wav"
            wav1 = root / "short.wav"
            _write_wav(wav0, 68.4, freq=220.0)   # 3 ranges at range_seconds=25 -> exercises seam crossings
            _write_wav(wav1, 24.7, freq=330.0)

            tracks_req = [
                {"index": 0, "audio": str(wav0), "duration": 68.4},
                {"index": 1, "audio": str(wav1), "duration": 24.7},
            ]
            identities = {
                0: {"engine": BOOK_ENGINE, "sha256": "t0"},
                1: {"engine": BOOK_ENGINE, "sha256": "t1"},
            }
            plans = book_audio.plan_tracks(tracks_req, range_seconds=25.0)
            self.assertGreaterEqual(len(plans[0]["ranges"]), 3)

            # 1. Sequential reference
            seq_pcm = root / "seq_pcm"
            seq_em = root / "seq_em"
            metas, _ = book_audio.decode_tracks(tracks_req, seq_pcm, workers=2, plans=plans)
            work = [{"index": m["index"], "pcm": str(seq_pcm / m["pcm"]), "samples": m["samples"],
                     "decode": m, "identity": identities[m["index"]]} for m in metas]
            book_encode.encode_tracks(DeterministicModel(), work, seq_em, None, batch_size=4)

            # 2. Pipelined
            pipe_pcm = root / "pipe_pcm"
            pipe_em = root / "pipe_em"
            seen_tracks = []
            pipe_stats = book_encode.encode_pipelined(
                DeterministicModel(), plans, pipe_pcm, pipe_em, identities,
                decode_workers=2, batch_size=4, on_track=seen_tracks.append,
            )

            self.assertEqual(sorted(info["index"] for info in seen_tracks), [0, 1])
            self.assertGreater(pipe_stats["decodeSeconds"], 0)
            for idx in (0, 1):
                seq_bytes = (seq_em / f"{idx}.f16").read_bytes()
                pipe_bytes = (pipe_em / f"{idx}.f16").read_bytes()
                self.assertEqual(pipe_bytes, seq_bytes, f"emissions mismatch on track {idx}")
            # All temporary PCM parts must be cleaned up (and no concatenated 0.pcm left behind).
            self.assertEqual(list(pipe_pcm.glob("*.pcm")), [])

    def test_encode_starts_before_decode_finishes_and_overlap_is_real(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "t0.wav", root / "t1.wav"
            _write_wav(wav0, 22.0, freq=200.0)
            _write_wav(wav1, 22.0, freq=350.0)
            tracks_req = [
                {"index": 0, "audio": str(wav0), "duration": 22.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ]
            plans = book_audio.plan_tracks(tracks_req, range_seconds=60.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            first_batch_started = threading.Event()
            second_track_blocked = threading.Event()
            real_decode_range = book_audio.decode_range

            def gated_decode_range(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                if plan["track"]["index"] == 1:
                    second_track_blocked.set()
                    # Track 1 waits until the GPU encoder has ALREADY started encoding track 0!
                    if not first_batch_started.wait(10.0):
                        raise AssertionError("encoder did not start while track 1 was still decoding")
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            def on_batch(_calls, _shape):
                first_batch_started.set()

            with mock.patch.object(book_audio, "decode_range", gated_decode_range):
                book_encode.encode_pipelined(
                    DeterministicModel(on_batch=on_batch), plans, root / "pcm", root / "em",
                    identities, decode_workers=2, batch_size=4,
                )
            self.assertTrue(first_batch_started.is_set())
            self.assertTrue(second_track_blocked.is_set())

    def test_decode_failure_aborts_encoder_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "t0.wav", root / "t1.wav"
            _write_wav(wav0, 22.0)
            _write_wav(wav1, 22.0)
            tracks_req = [
                {"index": 0, "audio": str(wav0), "duration": 22.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ]
            plans = book_audio.plan_tracks(tracks_req, range_seconds=60.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            real_decode_range = book_audio.decode_range

            def failing_decode(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                if plan["track"]["index"] == 1:
                    raise book_audio.DecodeFailed("corrupt track 1")
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            with mock.patch.object(book_audio, "decode_range", failing_decode):
                with self.assertRaises(book_audio.DecodeFailed):
                    book_encode.encode_pipelined(
                        DeterministicModel(), plans, root / "pcm", root / "em",
                        identities, decode_workers=2, batch_size=4,
                    )
            self.assertEqual(list((root / "pcm").glob("*.pcm")), [])

    def test_decode_failure_during_active_encoding_propagates_as_decode_failed_not_cancel(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "t0.wav", root / "t1.wav"
            _write_wav(wav0, 22.0)
            _write_wav(wav1, 22.0)
            plans = book_audio.plan_tracks([
                {"index": 0, "audio": str(wav0), "duration": 22.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ], range_seconds=60.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            encoded_first = threading.Event()
            real_decode_range = book_audio.decode_range

            def fail_after_encode(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                if plan["track"]["index"] == 1:
                    encoded_first.wait(10.0)
                    raise book_audio.DecodeFailed("corrupt mid-run track 1")
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            with mock.patch.object(book_audio, "decode_range", fail_after_encode):
                with self.assertRaises(book_audio.DecodeFailed):
                    book_encode.encode_pipelined(
                        DeterministicModel(on_batch=lambda _c, _s: encoded_first.set()),
                        plans, root / "pcm", root / "em", identities,
                        decode_workers=2, batch_size=1,
                    )
            self.assertEqual(list((root / "pcm").glob("*.pcm")), [])

    def test_encoder_failure_stops_decoder_and_cleans_pcm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "t0.wav", root / "t1.wav"
            _write_wav(wav0, 22.0)
            _write_wav(wav1, 22.0)
            plans = book_audio.plan_tracks([
                {"index": 0, "audio": str(wav0), "duration": 22.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ], range_seconds=60.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            decoder_saw_stop = threading.Event()
            real_decode_range = book_audio.decode_range

            def blocking_decode(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                if plan["track"]["index"] == 1:
                    while not (should_stop and should_stop()):
                        time.sleep(0.02)
                    decoder_saw_stop.set()
                    raise book_audio.DecodeCancelled()
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            def boom(_calls, _shape):
                raise RuntimeError("encoder exploded")

            with mock.patch.object(book_audio, "decode_range", blocking_decode):
                with self.assertRaisesRegex(RuntimeError, "encoder exploded"):
                    book_encode.encode_pipelined(
                        DeterministicModel(on_batch=boom), plans, root / "pcm", root / "em",
                        identities, decode_workers=2, batch_size=4,
                    )
            self.assertTrue(decoder_saw_stop.is_set())
            self.assertEqual(list((root / "pcm").glob("*.pcm")), [])

    def test_mid_run_early_pcm_unlink_and_monotonic_progress_across_out_of_order_tracks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "long.wav", root / "short.wav"
            _write_wav(wav0, 90.0, freq=220.0)  # 3 ranges of 30 s
            _write_wav(wav1, 22.0, freq=330.0)  # 1 range of 22 s
            plans = book_audio.plan_tracks([
                {"index": 0, "audio": str(wav0), "duration": 90.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ], range_seconds=30.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            pcm_dir = root / "pcm"
            part0_gone_before_part2 = threading.Event()
            real_decode_range = book_audio.decode_range

            def staged_decode(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                # Force track 1 to finish before track 0's range 2, and wait for part0 unlink before decoding part2.
                if plan["track"]["index"] == 0 and r == 2:
                    deadline = time.monotonic() + 10.0
                    p0 = pcm_dir / "0.part0.pcm"
                    while p0.exists() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    if not p0.exists():
                        part0_gone_before_part2.set()
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            seen_progress = []
            with mock.patch.object(book_audio, "decode_range", staged_decode):
                book_encode.encode_pipelined(
                    DeterministicModel(), plans, pcm_dir, root / "em", identities,
                    decode_workers=3, batch_size=2,
                    on_progress=lambda core_samples: seen_progress.append(core_samples),
                )
            self.assertTrue(part0_gone_before_part2.is_set(), "0.part0.pcm was not unlinked before range 2 finished")
            self.assertGreater(len(seen_progress), 2)
            self.assertEqual(seen_progress, sorted(seen_progress), "progress must be monotonically non-decreasing")

    def test_pipelined_yields_encode_queue_when_buffer_drains_and_another_job_waits(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "t0.wav", root / "t1.wav"
            _write_wav(wav0, 22.0, freq=200.0)
            _write_wav(wav1, 22.0, freq=320.0)
            plans = book_audio.plan_tracks([
                {"index": 0, "audio": str(wav0), "duration": 22.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ], range_seconds=60.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            queue = book_encode.EncodeQueue()
            job_a_encoded_t0 = threading.Event()
            job_b_ran = threading.Event()
            real_decode_range = book_audio.decode_range

            def gated_decode(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                if plan["track"]["index"] == 1:
                    # Wait until job B actually acquires the GPU queue while job A's buffer is empty!
                    if not job_b_ran.wait(10.0):
                        raise AssertionError("job A did not yield EncodeQueue while starved for track 1")
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            def job_b():
                job_a_encoded_t0.wait(10.0)
                with queue.hold("job-b", poll=0.01):
                    job_b_ran.set()

            thread_b = threading.Thread(target=job_b)
            thread_b.start()
            with mock.patch.object(book_audio, "decode_range", gated_decode):
                book_encode.encode_pipelined(
                    DeterministicModel(), plans, root / "pcm", root / "em", identities,
                    decode_workers=2, batch_size=4, queue=queue, job_key="job-a",
                    on_track=lambda info: job_a_encoded_t0.set() if info["index"] == 0 else None,
                )
            thread_b.join(5.0)
            self.assertTrue(job_b_ran.is_set())

    def test_cancel_during_pipelined_stops_both_threads_and_cleans_pcm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wav0, wav1 = root / "t0.wav", root / "t1.wav"
            _write_wav(wav0, 22.0)
            _write_wav(wav1, 22.0)
            plans = book_audio.plan_tracks([
                {"index": 0, "audio": str(wav0), "duration": 22.0},
                {"index": 1, "audio": str(wav1), "duration": 22.0},
            ], range_seconds=60.0)
            identities = {0: {"engine": BOOK_ENGINE, "sha256": "a"}, 1: {"engine": BOOK_ENGINE, "sha256": "b"}}

            stop = threading.Event()
            real_decode_range = book_audio.decode_range

            def slow_decode(plan, r, out, ffmpeg="ffmpeg", should_stop=None):
                if plan["track"]["index"] == 1:
                    while not (should_stop and should_stop()):
                        time.sleep(0.02)
                    raise book_audio.DecodeCancelled()
                return real_decode_range(plan, r, out, ffmpeg=ffmpeg, should_stop=should_stop)

            with mock.patch.object(book_audio, "decode_range", slow_decode):
                with self.assertRaises(book_encode.EncodeCancelled):
                    book_encode.encode_pipelined(
                        DeterministicModel(on_batch=lambda _c, _s: stop.set()),
                        plans, root / "pcm", root / "em", identities,
                        decode_workers=2, batch_size=4, should_stop=stop.is_set,
                    )
            self.assertEqual(list((root / "pcm").glob("*.pcm")), [])


@unittest.skipUnless(READY, "numpy, torch and ffmpeg are needed")
class WorkerJobPipelined(PipelineFixture):
    def test_worker_job_runs_end_to_end_with_pipelining_enabled(self):
        self.env["ALIGNMENT_BOOK_PIPELINE_DECODE_ENCODE"] = "1"
        jobs = self.jobs(FakeModel())
        with mock.patch.object(book_align, "plan_groups", lambda longform, should_stop=None:
                               self.plan(longform.em.shape[0])):
            jobs.start(self.request)
            status = self.wait(jobs)
        self.assertEqual(status["state"], "done", status)
        self.assertEqual(status["progress"]["tracksDecoded"], 2)
        self.assertEqual(status["progress"]["tracksEncoded"], 2)
        result = jobs.result("book-1")
        self.assertEqual(result["outcome"], "unsynced")  # FakeModel emits zero logits
        self.assertTrue(result["encode"]["pipelined"])
        self.assertGreater(result["stageTimings"]["encode"], 0)
        self.assertEqual([t["id"] for t in result["tracks"]], ["t0", "t1"])
        for row, track in zip(result["tracks"], self.tracks):
            self.assertTrue(row["durationOk"])
            self.assertAlmostEqual(row["decodedSeconds"], track["duration"], places=2)
        self.assertEqual(jobs.registry.budget.reserved(), 0)


if __name__ == "__main__":
    unittest.main()
