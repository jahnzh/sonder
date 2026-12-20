"""Range scheduling must not change the affinity of the job or encoder."""
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
import book_audio


@unittest.skipUnless(sys.platform == "linux", "Linux thread affinity")
class DecodePoolTests(unittest.TestCase):
    def setUp(self):
        patcher = mock.patch.object(book_audio, "os")
        self.os = patcher.start()
        self.addCleanup(patcher.stop)
        self.os.uname.return_value.release = "6.1-microsoft-standard-WSL2"
        self.os.sched_getaffinity.return_value = {2, 3, 6, 7}

    def test_spreads_workers_across_allowed_cores_before_siblings(self):
        caller = threading.get_ident()
        pins = {}

        def pin(pid, cpus):
            pins[threading.get_ident()] = (pid, cpus)

        self.os.sched_setaffinity.side_effect = pin
        gate = threading.Barrier(3, timeout=5)
        with mock.patch.object(Path, "read_text", side_effect=["2-3", "2-3", "6-7", "6-7"]):
            with book_audio._decode_pool(3) as pool:
                futures = [pool.submit(gate.wait) for _ in range(3)]
                for future in futures:
                    future.result()
        self.assertNotIn(caller, pins)
        self.assertCountEqual(pins.values(), [(0, {2}), (0, {6}), (0, {3})])

    def test_denied_affinity_keeps_pool_usable(self):
        self.os.sched_setaffinity.side_effect = PermissionError()
        with mock.patch.object(Path, "read_text", return_value="2-3"):
            with book_audio._decode_pool(1) as pool:
                self.assertEqual(pool.submit(int, "42").result(), 42)
        self.os.sched_setaffinity.assert_called_once_with(0, {2})

    def test_missing_topology_or_insufficient_cpus_use_normal_scheduling(self):
        with mock.patch.object(Path, "read_text", side_effect=FileNotFoundError()) as read:
            for workers in (1, 5):
                with book_audio._decode_pool(workers) as pool:
                    self.assertEqual(pool.submit(int, "42").result(), 42)
            read.assert_called_once()
        self.os.sched_setaffinity.assert_not_called()

    def test_non_wsl_host_leaves_scheduling_alone(self):
        self.os.uname.return_value.release = "6.1-generic"
        with book_audio._decode_pool(1) as pool:
            self.assertEqual(pool.submit(int, "42").result(), 42)
        self.os.sched_getaffinity.assert_not_called()
