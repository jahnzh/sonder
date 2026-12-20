"""The sparse matcher must locate real text and leave unsafe gaps alone."""
import importlib
import os
import sys
import unittest
from functools import wraps
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
import sparse_text


def needs(*modules):
    def decorate(test):
        @wraps(test)
        def run(self):
            for name in modules:
                try:
                    importlib.import_module(name)
                except ImportError:
                    if os.environ.get("SONDER_WORKER_PYTHON"):
                        raise
                    self.skipTest(f"sparse test dependency is not installed: {name}")
            return test(self)
        return run
    return decorate


class SparseTextTests(unittest.TestCase):
    def test_detects_language_from_text_and_refuses_unsupported(self):
        english = "The rabbit was in the garden and she said that he had the key to the door. " * 5
        german = "Der Mann war in der Stadt und die Frau hatte das Buch, das sie nicht lesen konnte. " * 5
        chinese = "他在那里的时候看见一个人走过来对他说今天我们一起回家吧。" * 5
        spanish = "Los hombres y las mujeres estaban en la casa para que sus amigos no se fueran con ella. " * 5
        self.assertEqual(sparse_text.detect_language([english], "eng"), "en")
        self.assertEqual(sparse_text.detect_language([german], "eng"), "de")
        self.assertEqual(sparse_text.detect_language([chinese], "eng"), "zh")
        self.assertIsNone(sparse_text.detect_language([spanish], "es"))
        self.assertIsNone(sparse_text.detect_language([english], "fr"))

    def test_explicit_japanese_tag_is_not_overridden_by_han_characters(self):
        japanese = "吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。" * 8
        for tag in ("ja", "ja-JP", "jpn"):
            with self.subTest(tag=tag):
                self.assertIsNone(sparse_text.detect_language([japanese], tag))

    @needs("rapidfuzz")
    def test_exact_timed_speech_locates_each_language(self):
        samples = {
            "en": "Alice followed the curious white rabbit down the long passage into the garden",
            "de": "Gregor erwachte eines Morgens aus unruhigen Träumen und fand sich verwandelt",
            "zh": "今天早晨我走过古老的街道听见远处有人轻轻说话",
        }
        for language, text in samples.items():
            with self.subTest(language=language):
                index = sparse_text.TextIndex([{"text": text}], language)
                points = index.locate([(text, 1., 7.)])
                self.assertGreater(len(points), 8)
                self.assertLess(points[0][0], points[-1][0])
                self.assertLess(points[0][1], points[-1][1])
                self.assertEqual(index.locate([("unrelated narration has no matching words here", 1., 7.)]), [])

    @needs("rapidfuzz", "pypinyin", "opencc")
    def test_mandarin_pinyin_can_match_homophones(self):
        text = "今天早晨我走过古老的街道听见远处有人轻轻说话"
        heard = "金天枣辰我走过谷老的街稻听见园处友仁青青说华"
        index = sparse_text.TextIndex([{"text": text}], "zh")
        self.assertEqual(index._locate([(heard, 1., 8.)], -1, False), [])
        self.assertGreater(len(index.locate([(heard, 1., 8.)])), 8)

    @needs("numpy")
    def test_map_uses_anchors_and_leaves_large_gaps_and_edges_unsynced(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(12)]
        index = sparse_text.TextIndex(sentences, "en")
        anchors = [[(5, 1.), (15, 2.)], [(35, 5.), (45, 6.)], [(85, 200.), (105, 202.)]]
        axis = np.arange(0, 205, .02)
        result = sparse_text.intervals(sentences, index, anchors, (axis, axis),
                                       [{"id": "track", "offset": 0., "duration": 205.}])
        ids = {row["paragraphId"] for row in result}
        self.assertEqual(ids, {"1", "2", "3", "9"})
        self.assertTrue(all(row["end"] > row["start"] for row in result))
        self.assertFalse(ids & {"0", "5", "6", "7", "11"})

    @needs("rapidfuzz")
    def test_reordered_matches_do_not_go_backwards(self):
        text = "Once the old clock struck midnight the mysterious visitor walked across the courtyard"
        index = sparse_text.TextIndex([{"text": text}], "en")
        self.assertEqual(index.locate([(text, 1., 7.)], after=len(index.text)), [])

    @needs("rapidfuzz")
    def test_repeated_text_does_not_become_a_unique_anchor(self):
        phrase = "the strange white rabbit ran across the old garden"
        index = sparse_text.TextIndex([{"text": "x " + phrase + " y " + phrase}], "en")
        self.assertEqual(index.locate([(phrase, 1., 7.)]), [])

    @needs("numpy")
    def test_an_edition_jump_with_implausible_local_pacing_is_not_filled(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(50)]
        index = sparse_text.TextIndex(sentences, "en")
        anchors = [[(1, 0.), (11, 1.)], [(411, 11.), (421, 12.)]]
        axis = np.arange(0, 15, .02)
        rows = sparse_text.intervals(sentences, index, anchors, (axis, axis),
                                     [{"id": "track", "offset": 0., "duration": 15.}])
        self.assertFalse(any(10 <= int(row["paragraphId"]) <= 30 for row in rows))

    @needs("numpy")
    def test_omitted_passage_is_not_filled_at_two_and_a_half_times_local_pace(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(80)]
        index = sparse_text.TextIndex(sentences, "en")
        # The neighboring clips read 10 characters/s. The gap would require 625
        # characters in 25 s: 375 more than the local narration supports.
        anchors = [[(0, 0.), (60, 6.)], [(685, 31.), (745, 37.)]]
        axis = np.arange(0, 40, .02)
        rows = sparse_text.intervals(sentences, index, anchors, (axis, axis),
                                     [{"id": "track", "offset": 0., "duration": 40.}])
        ids = {int(row["paragraphId"]) for row in rows}
        self.assertTrue({1, 2}.issubset(ids))
        self.assertFalse(ids & set(range(7, 68)))
        self.assertTrue({69, 70}.issubset(ids))

    @needs("numpy")
    def test_bridge_keeps_passages_with_supported_local_pace(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(40)]
        index = sparse_text.TextIndex(sentences, "en")
        anchors = [[(0, 0.), (60, 6.)], [(335, 31.), (395, 37.)]]
        axis = np.arange(0, 40, .02)
        rows = sparse_text.intervals(sentences, index, anchors, (axis, axis),
                                     [{"id": "track", "offset": 0., "duration": 40.}])
        self.assertTrue({"10", "20", "30"}.issubset({row["paragraphId"] for row in rows}))

    @needs("numpy")
    def test_long_gap_cannot_hide_hundreds_of_extra_characters_at_a_plausible_ratio(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(200)]
        index = sparse_text.TextIndex(sentences, "en")
        # A 1.375x bridge is under the relative limit, but still invents 375
        # characters over 25 seconds compared with both adjacent clips.
        anchors = [[(0, 0.), (240, 6.)], [(1615, 31.), (1855, 37.)]]
        axis = np.arange(0, 40, .02)
        rows = sparse_text.intervals(sentences, index, anchors, (axis, axis),
                                     [{"id": "track", "offset": 0., "duration": 40.}])
        ids = {int(row["paragraphId"]) for row in rows}
        self.assertTrue({1, 2}.issubset(ids))
        self.assertFalse(ids & set(range(30, 160)))
        self.assertTrue({162, 163}.issubset(ids))

    @needs("numpy")
    def test_extra_narration_is_not_mistaken_for_a_pause(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(40)]
        index = sparse_text.TextIndex(sentences, "en")
        # Both adjacent clips speak 10 characters per active second. Bridging
        # 275 characters over 55 seconds of speech would invent 27.5 seconds.
        anchors = [[(0, 0.), (60, 6.)], [(335, 61.), (395, 67.)]]
        axis = np.arange(0, 70, .02)
        tracks = [{"id": "track", "offset": 0., "duration": 70.}]
        active = sparse_text.intervals(sentences, index, anchors, (axis, axis), tracks)
        self.assertFalse({"10", "20", "30"} & {row["paragraphId"] for row in active})

        # The same wall-clock gap is supportable when half of it is silence.
        weights = np.where((axis >= 6.) & (axis < 33.5), .045, 1.)
        weighted = np.cumsum(weights) * .02
        paused = sparse_text.intervals(sentences, index, anchors, (axis, weighted), tracks)
        self.assertTrue({"10", "20", "30"}.issubset({row["paragraphId"] for row in paused}))

    @needs("numpy")
    def test_short_pauses_preserve_the_original_clock_exactly(self):
        import numpy as np
        rate = 16000
        pcm = np.tile(np.array([16000, -16000], dtype=np.int16), 60 * rate // 2)
        for start, end, level in ((6., 6.5, 0), (12., 13.2, 0), (20., 22.8, 0), (30., 31.6, 800), (42., 47., 0)):
            lo, hi = round(start * rate), round(end * rate)
            pcm[lo:hi] = np.where(pcm[lo:hi] > 0, level, -level)

        samples = pcm.astype(np.float32) / 32768
        rms = np.sqrt(np.mean(samples.reshape(-1, rate // 50) ** 2, axis=1))
        gate = max(.0002, float(np.quantile(rms, .85)) * .08)
        original = np.convolve((rms > gate).astype(np.float32), np.ones(7), mode="same") > 0
        original_clock = np.r_[0., np.cumsum(np.where(original, 1., .045)) / 50]
        _, clock = sparse_text.speech_clock([pcm])
        np.testing.assert_array_equal(clock, original_clock)

    @needs("numpy")
    def test_sustained_quiet_audio_is_not_treated_as_a_pause(self):
        import numpy as np
        import sparse_job

        rate = 16000
        end = 27.29
        # This is 26 dB below the surrounding audio, but is continuous signal,
        # not silence.  The old relative gate counted its 21 s as about 1 s.
        loud = np.tile(np.array([16000, -16000], dtype=np.int16), 40 * rate // 2)
        start_sample, end_sample = 6 * rate, round(end * rate)
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(15)]
        index = sparse_text.TextIndex(sentences, "en")
        anchors = [[(0, 0.), (60, 6.)], [(70, end), (150, end + 8.)]]
        tracks = [{"id": "track", "offset": 0., "duration": 40.}]

        def examine(level, intermittent=False, burst=False):
            pcm = loud.copy()
            pcm[start_sample:end_sample] = np.where(pcm[start_sample:end_sample] > 0, level, -level)
            if intermittent:
                for sample in range(start_sample, end_sample, rate // 2):
                    pcm[sample + 3 * rate // 10:min(sample + rate // 2, end_sample)] = 0
            if burst:
                a, b = 12 * rate, 12 * rate + rate // 5
                pcm[a:b] = np.where(loud[a:b] > 0, 800, -800)
            clock = sparse_text.speech_clock([pcm])
            speech = float(np.interp(end, *clock) - np.interp(6., *clock))
            rows = sparse_text.intervals(sentences, index, anchors, clock, tracks)
            probes = sparse_job.refinement_clips(anchors, tracks, "en", clock, 1, lambda: None)
            return speech, {row["paragraphId"] for row in rows}, probes

        for level, intermittent in ((800, False), (400, False), (800, True)):
            with self.subTest(level=level, intermittent=intermittent):
                speech, ids, probes = examine(level, intermittent=intermittent)
                self.assertGreater(speech, 19., "quiet sustained signal must remain audible to the clock")
                self.assertNotIn("6", ids)
                self.assertEqual(len(probes), 1, "an unsupported bridge remains eligible for a bounded retry")

        for pause_level in (0, 80):
            with self.subTest(pause_level=pause_level):
                speech, ids, probes = examine(pause_level)
                self.assertLess(speech, 1.5, "silence or low background noise should remain a pause")
                self.assertIn("6", ids)
                self.assertEqual(probes, [])
        speech, ids, probes = examine(80, burst=True)
        self.assertLess(speech, 1.5, "a short quiet noise must not erase a real pause")
        self.assertIn("6", ids)
        self.assertEqual(probes, [])

    def test_early_false_match_does_not_discard_the_rest_of_the_book(self):
        clips = [[(900, 0.), (910, 1.)], [(10, 15.), (20, 16.)],
                 [(30, 30.), (40, 31.)], [(50, 45.), (60, 46.)]]
        self.assertEqual(sparse_text.increasing_anchors(clips), clips[1:])

    @needs("rapidfuzz")
    def test_silent_mandarin_clip_does_not_build_the_pinyin_index(self):
        index = sparse_text.TextIndex([{"text": "今天我们一起走过古老的街道"}], "zh")
        with mock.patch.object(index, "_pinyin_index", side_effect=AssertionError("not needed")):
            self.assertEqual(index.locate([]), [])

    def test_text_index_obeys_cancellation(self):
        with self.assertRaises(sparse_text.Cancelled):
            sparse_text.TextIndex([{"text": "a long passage"}], "en", lambda: True)


if __name__ == "__main__":
    unittest.main()
