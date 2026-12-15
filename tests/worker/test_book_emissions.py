"""The cross-job track cache with complete, synthetic 29-label frames."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
from book_emissions import CACHE_FOLDER, EmissionCache, cache_key, cache_limit
from book_encode import FRAME_BYTES, complete_emissions, emission_paths, grid_frames
from book_session import DiskBudget, SessionRegistry


class TrackCache(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.budget = DiskBudget(100_000)
        self.size = FRAME_BYTES * grid_frames(16000)
        self.cache = self.budget.emission_cache = EmissionCache(self.root, self.budget, 2 * self.size)
        self.identity = {"engine": "model", "sha256": "recording"}

    def store(self, index):
        data, _ = emission_paths(self.root, index)
        data.write_bytes(bytes(self.size))
        self.cache.store(str(index), self.root, {"index": index, "samples": 16000, "frames": grid_frames(16000),
                                                "identity": self.identity, "classes": 29, "decode": {}})
        return data

    def test_identity_and_opt_in(self):
        for value in (None, "oops", "-1", "0"):
            self.assertEqual(cache_limit({"ALIGNMENT_BOOK_EMISSION_CACHE_BYTES": value}), 0)
        base = cache_key(self.identity, "cpu", 1)
        for key in ("engine", "sha256"):
            self.assertNotEqual(base, cache_key({**self.identity, key: "new"}, "cpu", 1))
        self.assertNotEqual(base, cache_key(self.identity, "cuda", 1))
        self.assertNotEqual(base, cache_key(self.identity, "cpu", 2))
        for symbol in ("STRIDE", "CONTAINER_FILTER", "CONTEXT"):
            with mock.patch(f"book_emissions.{symbol}", 99):
                self.assertNotEqual(base, cache_key(self.identity, "cpu", 1))

    def test_evict_unlinked_first_then_release_even_in_use_cache_links_for_a_job(self):
        active = self.store(0)
        self.store(1).unlink()
        self.store(2).unlink()
        self.assertEqual(list(self.cache.entries), ["0", "2"])
        self.assertEqual(self.budget.reserved(), 2 * self.size)
        jobs = SessionRegistry(self.budget)
        jobs.open("job", self.root / "job").reserve_disk(self.budget.total)
        self.assertEqual(self.budget.reserved(CACHE_FOLDER), 0)
        self.assertEqual(active.read_bytes(), bytes(self.size))

    def test_new_request_also_takes_priority_and_failed_deletes_stay_counted(self):
        self.store(0).unlink()
        with mock.patch.object(Path, "unlink", side_effect=OSError):
            self.cache.admit(self.budget.fits_now, "new", 200)
            self.cache._trim(0)
            self.assertEqual(self.budget.reserved(), self.size + 200)
        self.budget.admit(self.budget.fits_now, "new", self.budget.total)
        self.assertEqual(self.budget.reserved(CACHE_FOLDER), 0)

    def test_truncated_or_unreservable_track_is_an_ordinary_miss(self):
        data = self.store(0)
        dest = self.root / "emissions"
        self.budget.claim("job", self.budget.total - self.size)
        self.assertFalse(self.cache.restore("0", dest, 3, self.identity, "job"))
        self.assertFalse(dest.exists())
        self.budget.release("job")
        data.write_bytes(b"truncated")
        self.assertFalse(self.cache.restore("0", dest, 3, self.identity, "job"))
        self.assertIsNone(complete_emissions(dest, 3, self.identity))
        self.assertEqual(self.budget.reserved(), 0)

    def test_failed_publication_never_exposes_a_cache_link_as_writable_encoder_scratch(self):
        source = self.store(0)
        dest = self.root / "job"
        with mock.patch.object(Path, "write_bytes", side_effect=OSError):
            self.assertFalse(self.cache.restore("0", dest, 3, self.identity, "job"))
        self.assertIsNone(complete_emissions(dest, 3, self.identity))
        (dest / "3.f16.part").write_bytes(b"new encode")
        self.assertEqual(source.read_bytes(), bytes(self.size))

    def test_unsupported_hard_links_leave_no_reservation(self):
        with mock.patch("book_emissions.os.link", side_effect=OSError):
            self.store(0)
        self.assertEqual(self.budget.reserved(), 0)
        self.assertFalse(self.cache.entries)
