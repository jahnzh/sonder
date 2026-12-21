"""Whole-book requests keep their old wire identity when the rollout field is omitted."""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))


@unittest.skipUnless(importlib.util.find_spec("fastapi"), "FastAPI and Pydantic are optional outside worker hosts")
class SparseProtocolTests(unittest.TestCase):
    def test_old_and_new_start_requests(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.dict(os.environ, {
            "MEDIA_ROOT": root, "ALIGNMENT_BOOK_EMISSION_CACHE_BYTES": "0",
        }):
            import align
            request = {"jobId": "job", "recordingId": "recording", "language": "eng",
                       "sentences": [{"id": "p", "text": "An English sentence."}],
                       "tracks": [{"id": "t", "audio": "/unused/audio", "duration": 12.}]}
            with mock.patch.object(align, "_media_ready"), \
                 mock.patch.object(align, "checked_path", side_effect=lambda path, *_: Path(path)), \
                 mock.patch.object(align.book_jobs, "start", side_effect=lambda body: body):
                old = align._start_book_job(align.BookJobRequest.model_validate(request))
                sparse = align._start_book_job(align.BookJobRequest.model_validate({**request, "sparseSync": True}))
        self.assertNotIn("sparseSync", old)
        self.assertIs(sparse["sparseSync"], True)
        if evidence := os.environ.get("SONDER_WORKER_RESULTS"):
            Path(evidence, "contract").write_text("passed")


if __name__ == "__main__":
    unittest.main()
