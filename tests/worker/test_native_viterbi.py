"""Opt-in Rust Viterbi trial. See worker/native-viterbi/README.md to build and measure."""
import importlib.util
import statistics
import sys
import time
import unittest
from pathlib import Path

try:
    import numpy as np
except ImportError:
    np = None

ROOT = Path(__file__).resolve().parents[2]
LIB = ROOT / "worker/native-viterbi/target/release/libsonder_viterbi.so"


def load_trial():
    spec = importlib.util.spec_from_file_location("sonder_viterbi", LIB)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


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
    @classmethod
    def setUpClass(cls):
        cls.native = load_trial()

    def compare(self, args):
        from test_book_align import book_align
        for force in (False, True):
            result = path_bytes(self.native.viterbi(*args, force))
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

    def test_reject_invalid_arrays(self):
        em, ids, first, last, blank, sep, delta, costs = window()
        for args in ((em[:, ::-1], ids, first, last, blank, sep, delta, costs),
                     (em, ids - 100, first, last, blank, sep, delta, costs),
                     (em, ids, first, last + 1, blank, sep, delta, costs),
                     (em, ids, first, last, blank, em.shape[1], delta, costs),
                     (em, ids, first, last, blank, sep, delta, costs[:0])):
            with self.assertRaises(ValueError):
                self.native.viterbi(*args)


def benchmark():
    from test_book_align import book_align
    args = window()
    frames, tokens, junctions = len(args[0]), len(args[1]), len(args[2]) + 1
    print(f"{frames} frames, {tokens} tokens, {junctions} junctions")
    print("Traceback bytes, reference", frames * (tokens * 2 + junctions),
          "packed", frames * ((tokens + 1) // 2 + (junctions + 3) // 4))
    start = time.perf_counter()
    native = load_trial()
    print(f"Native extension load {(time.perf_counter() - start) * 1000:.2f} ms")
    expected = None
    for name, run in (("numpy", lambda: book_align.viterbi(*args, kernel="numpy")),
                      ("numba", lambda: book_align.viterbi(*args, kernel="numba")),
                      ("rust", lambda: native.viterbi(*args))):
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
