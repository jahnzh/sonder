"""The sparse matcher must locate real text and leave unsafe gaps alone."""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
import sparse_text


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

    def test_mandarin_pinyin_can_match_homophones(self):
        text = "今天早晨我走过古老的街道听见远处有人轻轻说话"
        heard = "金天枣辰我走过谷老的街稻听见园处友仁青青说华"
        index = sparse_text.TextIndex([{"text": text}], "zh")
        self.assertEqual(index._locate([(heard, 1., 8.)], -1, False), [])
        self.assertGreater(len(index.locate([(heard, 1., 8.)])), 8)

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

    def test_reordered_matches_do_not_go_backwards(self):
        text = "Once the old clock struck midnight the mysterious visitor walked across the courtyard"
        index = sparse_text.TextIndex([{"text": text}], "en")
        self.assertEqual(index.locate([(text, 1., 7.)], after=len(index.text)), [])

    def test_repeated_text_does_not_become_a_unique_anchor(self):
        phrase = "the strange white rabbit ran across the old garden"
        index = sparse_text.TextIndex([{"text": "x " + phrase + " y " + phrase}], "en")
        self.assertEqual(index.locate([(phrase, 1., 7.)]), [])

    def test_an_edition_jump_with_implausible_local_pacing_is_not_filled(self):
        import numpy as np
        sentences = [{"id": str(i), "text": "abcdefghij"} for i in range(50)]
        index = sparse_text.TextIndex(sentences, "en")
        anchors = [[(1, 0.), (11, 1.)], [(411, 11.), (421, 12.)]]
        axis = np.arange(0, 15, .02)
        rows = sparse_text.intervals(sentences, index, anchors, (axis, axis),
                                     [{"id": "track", "offset": 0., "duration": 15.}])
        self.assertFalse(any(10 <= int(row["paragraphId"]) <= 30 for row in rows))

    def test_early_false_match_does_not_discard_the_rest_of_the_book(self):
        clips = [[(900, 0.), (910, 1.)], [(10, 15.), (20, 16.)],
                 [(30, 30.), (40, 31.)], [(50, 45.), (60, 46.)]]
        self.assertEqual(sparse_text.increasing_anchors(clips), clips[1:])

    def test_silent_mandarin_clip_does_not_build_the_pinyin_index(self):
        index = sparse_text.TextIndex([{"text": "今天我们一起走过古老的街道"}], "zh")
        with mock.patch.object(index, "_pinyin_index", side_effect=AssertionError("not needed")):
            self.assertEqual(index.locate([]), [])

    def test_text_index_obeys_cancellation(self):
        with self.assertRaises(sparse_text.Cancelled):
            sparse_text.TextIndex([{"text": "a long passage"}], "en", lambda: True)


if __name__ == "__main__":
    unittest.main()
