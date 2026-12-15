"""Opt-in Rust Viterbi trial. See worker/native-viterbi/README.md to build and measure."""
import os
import statistics
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    import numpy as np
except ImportError:
    np = None

ROOT = Path(__file__).resolve().parents[2]
LIB = ROOT / "worker/native-viterbi/target/release/libsonder_viterbi.so"


@unittest.skipIf(np is None, "NumPy is not installed")
class Selection(unittest.TestCase):
    def test_default_and_missing_native_extension_keep_the_existing_kernel(self):
        from test_book_align import book_align
        fallback = "numba" if book_align.njit is not None else "numpy"
        with patch.object(book_align, "_native_viterbi", return_value=None) as load:
            with patch.dict(os.environ, ALIGNMENT_BOOK_NATIVE_VITERBI="0"):
                self.assertEqual(book_align.kernel_name(), fallback)
                load.assert_not_called()
            with patch.dict(os.environ, ALIGNMENT_BOOK_NATIVE_VITERBI="1"):
                self.assertEqual(book_align.kernel_name(), fallback)
                with self.assertRaisesRegex(RuntimeError, "unavailable"):
                    book_align.viterbi(*window(), kernel="rust")


def window():
    """Same 3,000-frame synthetic window as the audit, with no model or audiobook."""
    from test_book_align import Speaker, sentences, vocabulary, LABELS, book_align
    texts = sentences(5, 32, vocabulary(5))
    speaker = Speaker(5)
    for text in texts:
        speaker.say(text)
        speaker.pause(12)
    em = speaker.emissions()[:3000].astype(np.float32)
    aligner = book_align.LongForm(em, LABELS, texts)
    ids, first, last = aligner._graph(0, aligner._text_window(0, len(em), 0.28))
    skips = np.where(last > first, book_align.SKIP, 0.0)
    return em, ids, first, last, aligner.blank, aligner.sep, book_align.DELTA, skips


def path_bytes(path):
    end, starts, ends = path
    for values in (starts, ends):
        if values.dtype != np.int64 or values.ndim != 1:
            raise AssertionError("expected int64 vectors")
    return int(end), starts.tobytes(), ends.tobytes()


@unittest.skipUnless(np is not None and LIB.is_file(), "build the optional native kernel first")
class NativeViterbi(unittest.TestCase):
    def compare(self, args):
        from test_book_align import book_align
        for force in (False, True):
            result = path_bytes(book_align.viterbi(*args, force, kernel="rust"))
            for kernel in ("numpy", "numba") if book_align.njit is not None else ("numpy",):
                with self.subTest(force=force, kernel=kernel):
                    expected = book_align.viterbi(*args, force, kernel=kernel)
                    self.assertEqual(result, path_bytes(expected))

    def test_audit_window(self):
        self.compare(window())

    def test_ties_repeats_empty_sentences_and_skip_chains(self):
        rng = np.random.default_rng(197)
        for lengths in ([], [0], [0, 0, 0], [1], [0, 3, 0, 1], [2, 0, 5, 2, 0, 1]):
            last = np.cumsum(lengths, dtype=np.int64)
            first = last - np.asarray(lengths, dtype=np.int64)
            ids = rng.integers(2, 4, size=sum(lengths), dtype=np.int32)
            for frames in (0, 1, 2, 17, 63):
                em = rng.integers(-4, 1, size=(frames, 4)).astype(np.float32)
                for skip in (0.0, 8.0):
                    costs = np.where(first == last, 0.0, skip)
                    with self.subTest(lengths=lengths, frames=frames, skip=skip):
                        self.compare((em, ids, first, last, 0, 1, 1.5, costs))

    def test_opt_in_runs_a_multi_window_alignment(self):
        from test_book_align import Speaker, sentences, vocabulary, LABELS, book_align
        texts = sentences(11, 24, vocabulary(11))
        speaker = Speaker(11)
        for text in texts:
            speaker.say(text)
            speaker.pause(12)
        em = speaker.emissions()
        reference = book_align.LongForm(em, LABELS, texts, kernel="numpy").run()
        with patch.dict(os.environ, ALIGNMENT_BOOK_NATIVE_VITERBI="1"):
            self.assertEqual(book_align.kernel_name(), "rust")
            aligner = book_align.LongForm(em, LABELS, texts)
            with patch.object(book_align, "_viterbi_numpy", side_effect=AssertionError("unexpected fallback")):
                self.assertEqual(aligner.run(), reference)
            self.assertGreater(aligner.stats["windows"], 1)

    def test_reject_invalid_arrays(self):
        from test_book_align import book_align
        em, ids, first, last, blank, sep, delta, costs = window()
        for args in ((em[:, ::-1], ids, first, last, blank, sep, delta, costs),
                     (em, ids - 100, first, last, blank, sep, delta, costs),
                     (em, ids, first, last + 1, blank, sep, delta, costs),
                     (em, ids, first, last, blank, em.shape[1], delta, costs),
                     (em, ids, first, last, blank, sep, delta, costs[:0])):
            with self.assertRaises(ValueError):
                book_align._native_viterbi()(*args)


def benchmark():
    from test_book_align import book_align
    args = window()
    frames, tokens, junctions = len(args[0]), len(args[1]), len(args[2]) + 1
    print(f"{frames} frames, {tokens} tokens, {junctions} junctions")
    print("Traceback bytes, reference", frames * (tokens * 2 + junctions),
          "packed", frames * ((tokens + 1) // 2 + (junctions + 3) // 4))
    start = time.perf_counter()
    if book_align._native_viterbi() is None:
        raise RuntimeError("build the Rust extension first")
    print(f"Native extension load {(time.perf_counter() - start) * 1000:.2f} ms")
    expected = None
    for name, run in (("numpy", lambda: book_align.viterbi(*args, kernel="numpy")),
                      ("numba", lambda: book_align.viterbi(*args, kernel="numba")),
                      ("rust", lambda: book_align.viterbi(*args, kernel="rust"))):
        samples = []
        for _ in range(8):
            start = time.perf_counter()
            result = run()
            samples.append((time.perf_counter() - start) * 1000)
            if expected is None:
                expected = path_bytes(result)
            if path_bytes(result) != expected:
                raise AssertionError(f"{name} path differs from NumPy")
        print(f"{name} first {samples[0]:.2f} ms, warm median {statistics.median(samples[1:]):.2f} ms")


if __name__ == "__main__":
    if sys.argv[1:] == ["--benchmark"]:
        benchmark()
    else:
        unittest.main()
