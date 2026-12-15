"""Optional, worker-local reuse of complete per-track emissions between book jobs.

A link is published atomically under one cache lock. The index lives only as long as
this worker, so every hit was produced here, by this model and software installation.
Both links are charged independently. Eviction cannot invalidate an active job's file.
"""
import hashlib
import json
import os
import threading
from collections import OrderedDict
from pathlib import Path

from book_encode import CLASSES, FRAME_BYTES, emission_paths, encode_batch, grid_frames
from book_session import DiskFull
from ctc_acoustic import CORE, CONTEXT, RECEPTIVE_FIELD, STRIDE
from book_audio import CONTAINER_FILTER, RANGE_SECONDS, SAMPLE_RATE

CACHE_FOLDER = ".book-emissions-v1"  # cannot be a job id
MAX_TRACKS = 4096


def cache_limit(env):
    try:
        return max(0, int(env.get("ALIGNMENT_BOOK_EMISSION_CACHE_BYTES", 0)))
    except (TypeError, ValueError):
        return 0


def cache_key(identity, device, duration):
    # Duration is the decoder's fallback when a container cannot be probed.
    settings = [identity, CONTAINER_FILTER, RANGE_SECONDS, SAMPLE_RATE, duration,
                CORE, CONTEXT, STRIDE, RECEPTIVE_FIELD, CLASSES, "s16le-f16",
                str(device), "fp16" if str(device).startswith("cuda") else "fp32",
                encode_batch(device=device)]
    return hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()


def version(path):
    stat = path.stat()
    return stat.st_ino, stat.st_size, stat.st_mtime_ns


class EmissionCache:
    def __init__(self, root, budget, limit):
        self.root = Path(root) / CACHE_FOLDER
        self.budget = budget
        self.limit = min(limit, budget.total)
        self.entries = OrderedDict()
        self.lock = threading.Lock()  # used only by book work, never by health or a window request
        budget.park(CACHE_FOLDER)

    def _drop(self, key):
        path, stamp, _info = self.entries[key]
        try:
            path.unlink(missing_ok=True)
        except OSError:
            return  # the file keeps its reservation
        del self.entries[key]
        self.budget.claim(CACHE_FOLDER, self.budget.reserved(CACHE_FOLDER) - stamp[1])

    def _trim(self, target, count=MAX_TRACKS):
        # Oldest first, preferring entries whose last link is the cache's.
        if self.budget.reserved(CACHE_FOLDER) <= target and len(self.entries) <= count:
            return
        for linked in (False, True):
            for key in list(self.entries):
                if self.budget.reserved(CACHE_FOLDER) <= target and len(self.entries) <= count:
                    return
                try:
                    if not linked and self.entries[key][0].stat().st_nlink > 1:
                        continue
                except OSError:
                    pass
                self._drop(key)

    def admit(self, reserve, key, size):
        """Make room for a job before a reservation. Do not wait holding this lock."""
        with self.lock:
            used = self.budget.reserved() - self.budget.reserved(key)
            if used + size > self.budget.total:
                self._trim(self.budget.reserved(CACHE_FOLDER) - (used + size - self.budget.total))
            return reserve(key, size)

    def store(self, key, folder, info):
        source, _ = emission_paths(folder, info["index"])
        size = info["frames"] * FRAME_BYTES
        if not 0 < size <= self.limit or info["frames"] != grid_frames(info["samples"]):
            return
        with self.lock:
            if key in self.entries:
                return
            try:
                stamp = version(source)
                if stamp[1] != size or info["classes"] != CLASSES:
                    return
                self.root.mkdir(mode=0o700, exist_ok=True)
                self._trim(self.limit - size, MAX_TRACKS - 1)
                before = self.budget.reserved(CACHE_FOLDER)
                if before + size > self.limit or len(self.entries) >= MAX_TRACKS:
                    return
                self.budget.fits_now(CACHE_FOLDER, before + size)
                path = self.root / key
                try:
                    os.link(source, path)
                except OSError:
                    self.budget.claim(CACHE_FOLDER, before)
                    return
                self.entries[key] = (path, stamp, info)
            except (OSError, DiskFull):
                return  # no headroom for a second reservation, or links unavailable

    def restore(self, key, folder, index, identity, job_key):
        """Reserve the new job's link and metadata before making either visible."""
        with self.lock:
            if key not in self.entries:
                return False
            path, stamp, info = self.entries[key]
            data, meta = emission_paths(folder, index)
            try:
                current = version(path)
            except OSError:
                self._drop(key)
                return False
            try:
                if info["identity"] != identity or current != stamp:
                    self._drop(key)
                    return False
                decode = dict(info["decode"], index=index, pcm=f"{index}.pcm")
                metadata = json.dumps(dict(info, index=index, decode=decode)).encode()
                self.budget.fits_now(job_key, self.budget.reserved(job_key) + stamp[1] + len(metadata))
                data.parent.mkdir(parents=True, exist_ok=True)
                # The metadata is the commit marker. Never link to the encoder's
                # writable .f16.part, even temporarily, in case the restore fails.
                meta.unlink(missing_ok=True)
                data.unlink(missing_ok=True)
                os.link(path, data)
                temporary = meta.with_suffix(".json.part")
                temporary.write_bytes(metadata)
                temporary.replace(meta)
                self.entries.move_to_end(key)
                return True
            except (OSError, DiskFull):
                return False  # an ordinary miss. The next stage remeasures the job's files.
