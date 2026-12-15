"""Standalone experiment contracts. No models, networks or CUDA libraries required."""
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, call

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/alignment-replication"))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
from nano_trial import run_on_device, score_sample, sentence_intervals


class Devices(unittest.TestCase):
    def test_cpu_only_host(self):
        run = Mock(return_value="result")
        self.assertEqual(run_on_device(False, lambda: False, run), ("result", "CUDA unavailable"))
        run.assert_called_once_with("cpu")

    def test_forced_cpu_does_not_probe_cuda(self):
        self.assertEqual(run_on_device(True, self.fail, str), ("cpu", None))

    def test_prefers_cuda(self):
        self.assertEqual(run_on_device(False, lambda: True, str), ("cuda", None))

    def test_oom_retries_once(self):
        run = Mock(side_effect=[RuntimeError("CUDA out of memory"), "result"])
        self.assertEqual(run_on_device(False, lambda: True, run), ("result", "CUDA out of memory"))
        self.assertEqual(run.call_args_list, [call("cuda"), call("cpu")])

    def test_cuda_library_failure(self):
        run = Mock(side_effect=[RuntimeError("CUBLAS_STATUS_ALLOC_FAILED"), "result"])
        self.assertEqual(run_on_device(False, lambda: True, run), ("result", "CUBLAS_STATUS_ALLOC_FAILED"))

    def test_no_loop_on_cpu_failure(self):
        run = Mock(side_effect=RuntimeError("CUDA driver failed"))
        with self.assertRaisesRegex(RuntimeError, "driver failed"):
            run_on_device(False, lambda: True, run)
        self.assertEqual(run.call_args_list, [call("cuda"), call("cpu")])

    def test_model_errors_stay_visible(self):
        run = Mock(side_effect=RuntimeError("invalid model with tensors on cuda:0 and cpu"))
        with self.assertRaisesRegex(RuntimeError, "invalid model"):
            run_on_device(False, lambda: True, run)
        run.assert_called_once_with("cuda")


class Intervals(unittest.TestCase):
    def setUp(self):
        self.reference = dict(words=["start", "end"] * 128, sentence_owners=[i // 2 for i in range(256)])
        self.result = dict(chunks=[dict(text=w, timestamp=[i, i + 1])
                                   for i, w in enumerate(self.reference["words"])], unaligned_words=[])

    def test_sentence_uses_outer_boundaries(self):
        intervals = sentence_intervals(self.reference, self.result)
        self.assertEqual(intervals[-1], dict(index=127, start=254, end=256))

    def test_missing_word_leaves_a_gap_without_shifting_later_times(self):
        del self.result["chunks"][1]
        self.result["unaligned_words"].append(dict(index=1, text="end"))
        intervals = sentence_intervals(self.reference, self.result)
        self.assertEqual(len(intervals), 127)
        self.assertEqual(intervals[0], dict(index=1, start=2, end=4))

    def test_refuses_changed_tokenization(self):
        self.result["chunks"][1]["text"] = "changed"
        with self.assertRaisesRegex(ValueError, "tokens"):
            sentence_intervals(self.reference, self.result)

    def test_timing_success_does_not_hide_an_unrelated_match(self):
        sentences = [str(i) for i in range(128)]
        self.reference["sentences"] = sentences
        gold = dict(sentences=[dict(index=i, text=text, start=i * 2, end=i * 2 + 2)
                               for i, text in enumerate(sentences)])
        processor = Mock()
        processor.align_word_timestamps.return_value = dict(chunks=[{}, {}], alignment_error=None)
        report = score_sample(self.reference, gold, self.result, processor, None, None, None)
        self.assertTrue(report["timing"]["passed"])
        self.assertEqual(report["unrelated_timed_words"], 2)
        gold["sentences"][0]["text"] = "wrong"
        with self.assertRaisesRegex(ValueError, "utterances differ"):
            score_sample(self.reference, gold, self.result, processor, None, None, None)
