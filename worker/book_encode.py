"""One continuous encode of a recording for a whole-book job (#402), and the per-GPU encode queue.

The windows of all tracks (each track on its own sample grid: 20 s cores with 5 s context, as
`ctc_acoustic.chunks`) form one stream; consecutive windows of equal length are batched, so no batch is
padded. Each track's emissions (float16 log-probabilities over the model's 29 labels, frame i of a track
centred at its sample 200 + 320 i) are written to their own file as soon as the track is complete, so a
restart encodes only the tracks that were not finished.

One encode runs on a device at a time: `EncodeQueue` admits jobs in arrival order and the others wait,
reporting their place. The window endpoints (`/align`, `/anchor`, `/anchor-batch`) do not use the queue.
Each batch of the encode also holds one slot of the window endpoints' gate (`admit`, the worker's
`deadline.Gate.hold_background`): a batch starts only when no window request runs or waits, and a window
request that arrives during a batch waits for it (at most one batch, kept short: see CPU_BATCH).
"""
import json
import os
import threading
import time
from collections import deque
from contextlib import contextmanager, nullcontext
from pathlib import Path

from ctc_acoustic import CONTEXT, CORE, RECEPTIVE_FIELD, STRIDE, chunks, core_frames, is_out_of_memory
from deadline import GateWaitStopped

CLASSES = 29
FRAME_BYTES = CLASSES * 2
# A window request that finds a batch on the device waits for it (deadline.Gate), so a batch stays short.
# Measured on WSL (2026-11-15, 30 s windows, results back on the CPU): 8 windows on the RTX 3070 Ti in
# float16 take 0.13 s; on the CPU in float32 one window takes 0.93 s with 8 threads, 1.3 s with 4 and
# 4.8 s with 1, and 8 windows 12.9 s with 4. So a CPU batch is one window.
DEFAULT_BATCH = 8
CPU_BATCH = 1


class EncodeCancelled(Exception):
    pass


def encode_batch(env=None, device="cuda"):
    """Windows per batch: ALIGNMENT_BOOK_ENCODE_BATCH (1-64), else 8 on a GPU and 1 on the CPU."""
    env = os.environ if env is None else env
    default = CPU_BATCH if str(device).startswith("cpu") else DEFAULT_BATCH
    try:
        value = int(env.get("ALIGNMENT_BOOK_ENCODE_BATCH", str(default)))
    except (TypeError, ValueError):
        return default
    return value if 1 <= value <= 64 else default


class EncodeQueue:
    """First come, first served admission to one device's encoder."""

    def __init__(self):
        # Guards the queue's list only, never held across I/O (wait() releases it); book job threads and
        # status (position) wait on it, no window request does.
        self._condition = threading.Condition()
        self._waiting = []
        self._holder = None

    def position(self, key):
        """0 while `key` holds the encoder, 1.. while it waits, None otherwise."""
        with self._condition:
            if self._holder == key:
                return 0
            return self._waiting.index(key) + 1 if key in self._waiting else None

    @property
    def holder(self):
        return self._holder

    def has_waiters(self):
        """True while at least one other job is waiting behind the current holder."""
        with self._condition:
            return bool(self._waiting)

    @contextmanager
    def hold(self, key, should_stop=None, poll=0.5):
        with self._condition:
            self._waiting.append(key)
            try:
                while self._holder is not None or self._waiting[0] != key:
                    if should_stop is not None and should_stop():
                        raise EncodeCancelled()
                    self._condition.wait(poll)
                self._holder = key
            finally:
                self._waiting.remove(key)
                self._condition.notify_all()
        try:
            yield
        finally:
            with self._condition:
                self._holder = None
                self._condition.notify_all()


_QUEUES = {}
_QUEUES_LOCK = threading.Lock()  # the dict only; book job threads and status


def encode_queue(device):
    """The queue of one device ("cuda:0", "cpu", ...); one encode at a time per GPU (and per CPU host)."""
    key = str(device)
    if key == "cuda":
        key = "cuda:0"
    with _QUEUES_LOCK:
        return _QUEUES.setdefault(key, EncodeQueue())


def emission_paths(folder, index):
    folder = Path(folder)
    return folder / f"{index}.f16", folder / f"{index}.json"


def complete_emissions(folder, index, identity):
    """Frames of a finished track's emissions with this identity, or None."""
    data, meta = emission_paths(folder, index)
    try:
        info = json.loads(meta.read_text())
        size = data.stat().st_size
    except (OSError, ValueError):
        return None
    if info.get("identity") != identity or info.get("classes") != CLASSES or size != info.get("frames", -1) * FRAME_BYTES:
        return None
    return info["frames"]


def windows(tracks):
    """(track position, core start, core end, context start, context end) for every track in order."""
    for position, track in enumerate(tracks):
        for start, end, lo, hi in chunks(track["samples"]):
            yield position, start, end, lo, hi


def batches(items, size):
    current = []
    for item in items:
        if current and (item[4] - item[3] != current[0][4] - current[0][3] or len(current) == size):
            yield current
            current = []
        current.append(item)
    if current:
        yield current


def grid_frames(samples):
    """Frames a window of `samples` has on the book aligner's grid (stride 320, receptive field 400)."""
    return max(0, (samples - RECEPTIVE_FIELD) // STRIDE + 1)


def thread_stats(stats, count):
    """The torch threads of the CPU batches so far, {min, max, last}, after one more batch of `count`."""
    if stats is None:
        return {"min": count, "max": count, "last": count}
    return {"min": min(stats["min"], count), "max": max(stats["max"], count), "last": count}


def _infer_batch(model, waves, group, admit, on_cpu, threads, used_threads):
    """Run one batched forward pass, check the model's frame grid, and return `(parts, used_threads)`."""
    from ctc_acoustic import use_cpu_threads
    torch = model.torch
    with (admit() if admit is not None else nullcontext()), torch.inference_mode():
        if on_cpu and threads is not None:
            # Asked once the slot is held, so the count is the one free while the batch runs.
            count = threads()
            use_cpu_threads(torch, count)
            used_threads = thread_stats(used_threads, count)
        wave = torch.from_numpy(waves).to(device=model.device, dtype=model.dtype)
        logits, _ = model.model(wave)
        out = logits.float().log_softmax(-1)
        valid = out.shape[1]
        if valid != grid_frames(waves.shape[1]):
            # Another frame grid would put every frame at the wrong time (book_align.frame_boundary).
            raise RuntimeError(f"The book model gave {valid} frames for a window of {waves.shape[1]} "
                               f"samples, not the {grid_frames(waves.shape[1])} of its frame grid.")
        parts = []
        for row, (p, start, end, lo, _hi) in enumerate(group):
            first, last = core_frames(start, end, lo, valid)
            parts.append((p, out[row, first:last].to(torch.float16).cpu().numpy()))
    return parts, used_threads


class RangePcmReader:
    """Streams exact `ctc_acoustic.chunks` windows across decoded `part<r>.pcm` files of one track,
    reading seamlessly across range seams and unlinking spent range files as the cursor advances."""

    def __init__(self, ranges):
        self._ranges = list(ranges)
        self._parts = {}  # r -> [r_start, r_end, Path, memmap_or_None]
        self._next_r = 0
        self.contiguous_end = 0
        self.is_final = False
        self.final_samples = None
        self.cursor = 0

    def add_range(self, r, path, samples):
        r_start, planned_end = self._ranges[r]
        r_end = planned_end if planned_end is not None else r_start + int(samples)
        self._parts[r] = [r_start, r_end, Path(path), None]
        while self._next_r in self._parts:
            self.contiguous_end = self._parts[self._next_r][1]
            self._next_r += 1
        if self._next_r == len(self._ranges):
            self.is_final = True
            self.final_samples = self.contiguous_end

    def next_windows(self):
        out = []
        if self.is_final:
            total = self.final_samples or 0
            while self.cursor < total:
                start = self.cursor
                end = min(total, start + CORE)
                lo = max(0, start - CONTEXT)
                hi = min(total, end + CONTEXT)
                out.append((start, end, lo, hi))
                self.cursor = end
            return out
        while self.cursor + CORE + CONTEXT <= self.contiguous_end:
            start = self.cursor
            end = start + CORE
            lo = max(0, start - CONTEXT)
            hi = end + CONTEXT
            out.append((start, end, lo, hi))
            self.cursor = end
        return out

    def _memmap(self, entry):
        import numpy as np
        if entry[3] is None:
            if entry[1] <= entry[0]:
                entry[3] = np.empty(0, dtype="<i2")
            else:
                entry[3] = np.memmap(entry[2], dtype="<i2", mode="r")
        return entry[3]

    def read_slice(self, lo, hi):
        import numpy as np
        pieces = []
        for r in sorted(self._parts):
            entry = self._parts[r]
            r_start, r_end = entry[0], entry[1]
            if r_end <= lo:
                continue
            if r_start >= hi:
                break
            mm = self._memmap(entry)
            a = max(lo, r_start) - r_start
            b = min(hi, r_end) - r_start
            if r_start <= lo and r_end >= hi:
                return mm[a:b]
            pieces.append(mm[a:b])
        if not pieces:
            return np.empty(0, dtype="<i2")
        return pieces[0] if len(pieces) == 1 else np.concatenate(pieces)

    def release_before(self, min_sample):
        for r in list(self._parts):
            entry = self._parts[r]
            if entry[1] <= min_sample:
                entry[3] = None
                entry[2].unlink(missing_ok=True)
                del self._parts[r]

    def close_all(self):
        for r in list(self._parts):
            entry = self._parts.pop(r)
            entry[3] = None
            entry[2].unlink(missing_ok=True)


def encode_tracks(model, tracks, folder, identity, batch_size=None, should_stop=None, on_track=None,
                  on_progress=None, load_pcm=None, admit=None, threads=None):
    """Encode `tracks` ([{"index", "pcm", "samples"}]) into `folder/<index>.f16` with `<index>.json`.

    `model` is the host's book model, `ctc_acoustic.AcousticModel` or `ctc_sewd.SewdModel` (its `.model`,
    `.torch`, `.device`, `.dtype`); `.model(wave)` returns (logits over the 29 labels, ...), one frame per 320
    samples, which is checked per batch. `admit()`, when
    given, returns the context held around each batch's inference (one gate slot). On the CPU, `threads()`,
    when given, is the torch thread count for the next batch, asked just before it runs (`cpu_share`: the
    cores no other job holds). Returns stats.
    """
    import numpy as np
    torch = model.torch
    device_type = getattr(model.device, "type", model.device)
    on_cpu = str(device_type).startswith("cpu")
    used_threads = None
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    batch_size = batch_size or encode_batch(device=device_type)
    load_pcm = load_pcm or (lambda track: np.memmap(track["pcm"], dtype="<i2", mode="r"))
    audio = {}
    handles = {}
    frames = {}
    remaining = {}
    for position, track in enumerate(tracks):
        remaining[position] = sum(1 for _ in chunks(track["samples"]))
    started = time.monotonic()
    encoded_samples = 0
    halvings = 0
    pending = list(batches(windows(tracks), batch_size))
    pending.reverse()

    def finish(position):
        track = tracks[position]
        handle = handles.pop(position, None)
        data, meta = emission_paths(folder, track["index"])
        part = data.with_suffix(".f16.part")
        if handle is None:
            part.write_bytes(b"")
        else:
            handle.close()
        part.replace(data)
        info = {"index": track["index"], "frames": frames.get(position, 0), "classes": CLASSES,
                "identity": track.get("identity", identity), "samples": track["samples"], "decode": track.get("decode")}
        temporary = meta.with_suffix(".json.part")
        temporary.write_text(json.dumps(info))
        temporary.replace(meta)
        audio.pop(position, None)
        if on_track is not None:
            on_track(info)

    try:
        for position, track in enumerate(tracks):
            if remaining[position] == 0:
                finish(position)
        while pending:
            if should_stop is not None and should_stop():
                raise EncodeCancelled()
            group = pending.pop()
            for item in group:
                if item[0] not in audio:
                    audio[item[0]] = load_pcm(tracks[item[0]])
            waves = np.stack([np.asarray(audio[p][lo:hi], dtype=np.float32) / 32768.0
                              for p, _s, _e, lo, hi in group])
            try:
                parts, used_threads = _infer_batch(model, waves, group, admit, on_cpu, threads, used_threads)
            except GateWaitStopped:
                raise EncodeCancelled()
            except Exception as error:
                if not is_out_of_memory(error) or len(group) == 1:
                    raise
                if model.device.type == "cuda":
                    torch.cuda.empty_cache()
                half = len(group) // 2
                pending.extend([group[half:], group[:half]])
                halvings += 1
                continue
            encoded_samples += waves.size
            for p, chunk in parts:
                if p not in handles:
                    data, _ = emission_paths(folder, tracks[p]["index"])
                    handles[p] = data.with_suffix(".f16.part").open("wb")
                chunk.tofile(handles[p])
                frames[p] = frames.get(p, 0) + len(chunk)
            for p, *_rest in group:
                remaining[p] -= 1
                if remaining[p] == 0:
                    finish(p)
            if on_progress is not None:
                on_progress(group[-1][0], group[-1][2])
    finally:
        for handle in handles.values():
            handle.close()
    elapsed = time.monotonic() - started
    total = sum(track["samples"] for track in tracks)
    return {"encodeSeconds": elapsed, "encodedAudioSeconds": encoded_samples / 16000,
            "audioSeconds": total / 16000, "realtime": (total / 16000 / elapsed) if elapsed else None,
            "batch": batch_size, "oomHalvings": halvings,
            "threads": used_threads}


def encode_pipelined(model_or_loader, plans, decoded_dir, emissions_dir, identities, *,
                     decode_workers=None, batch_size=None, should_stop=None, on_track_decoded=None,
                     on_track=None, on_progress=None, admit=None, threads=None, cpu=None,
                     queue=None, job_key=None, on_encode_start=None, gpu_monitor=None, ffmpeg="ffmpeg"):
    """Overlap CPU range decoding (`book_audio.decode_ranges`) with GPU/device CTC encoding (#1012).

    Produces byte-for-byte identical `<index>.f16` / `<index>.json` emissions to `decode_tracks` +
    `encode_tracks` while unlinking each decoded `part<r>.pcm` as soon as the window cursor moves past it.
    `model_or_loader` may be a loaded model or a zero-arg callable invoked inside `queue.hold` + `admit()`.
    """
    import numpy as np
    import book_audio

    decoded_dir = Path(decoded_dir)
    emissions_dir = Path(emissions_dir)
    decoded_dir.mkdir(parents=True, exist_ok=True)
    emissions_dir.mkdir(parents=True, exist_ok=True)

    count = len(plans)
    readers = [RangePcmReader(plan["ranges"]) for plan in plans]
    ready = [deque() for _ in range(count)]
    decoded_meta = [None] * count
    finished = [False] * count
    handles = {}
    frames = {}

    cond = threading.Condition()
    stop_event = threading.Event()
    decode_done = False
    decode_error = [None]
    decode_elapsed = [0.0]

    def stop_all():
        return stop_event.is_set() or (should_stop is not None and should_stop())

    def on_range(track_pos, r, path, samples):
        with cond:
            reader = readers[track_pos]
            reader.add_range(r, path, samples)
            for win in reader.next_windows():
                ready[track_pos].append(win)
            cond.notify_all()

    def handle_track_decoded(track_pos, meta):
        with cond:
            decoded_meta[track_pos] = meta
            cond.notify_all()
        if on_track_decoded is not None:
            on_track_decoded(track_pos, meta)

    def run_decoder():
        try:
            claim_ctx = cpu.claim(decode_workers) if (cpu is not None and decode_workers) else nullcontext()
            with claim_ctx:
                _, elapsed = book_audio.decode_ranges(
                    plans, decoded_dir, workers=decode_workers, should_stop=stop_all,
                    on_range=on_range, on_track_decoded=handle_track_decoded, ffmpeg=ffmpeg,
                )
            decode_elapsed[0] = elapsed
        except BaseException as exc:
            decode_error[0] = exc
            stop_event.set()
        finally:
            nonlocal decode_done
            with cond:
                decode_done = True
                cond.notify_all()

    def finish_track(p):
        if finished[p]:
            return
        finished[p] = True
        plan = plans[p]
        idx = plan["track"]["index"]
        handle = handles.pop(p, None)
        data, meta_path = emission_paths(emissions_dir, idx)
        part = data.with_suffix(".f16.part")
        if handle is None:
            part.write_bytes(b"")
        else:
            handle.close()
        part.replace(data)
        total_samples = readers[p].final_samples or 0
        info = {"index": idx, "frames": frames.get(p, 0), "classes": CLASSES,
                "identity": identities[idx], "samples": total_samples, "decode": decoded_meta[p]}
        temporary = meta_path.with_suffix(".json.part")
        temporary.write_text(json.dumps(info))
        temporary.replace(meta_path)
        readers[p].close_all()
        if on_track is not None:
            on_track(info)

    def has_work_locked():
        for p in range(count):
            if ready[p]:
                return True
            if not finished[p] and readers[p].is_final and decoded_meta[p] is not None:
                return True
        return False

    def pop_batch_locked(limit):
        group = []
        target_len = None
        for p in range(count):
            dq = ready[p]
            while dq and len(group) < limit:
                win = dq[0]
                wlen = win[3] - win[2]
                if target_len is None:
                    target_len = wlen
                elif wlen != target_len:
                    return group
                dq.popleft()
                group.append((p, *win))
            if len(group) >= limit:
                break
        return group

    def flush_completed_tracks_locked():
        to_finish = []
        for p in range(count):
            if not finished[p] and not ready[p] and readers[p].is_final and decoded_meta[p] is not None:
                to_finish.append(p)
        return to_finish

    overall_started = time.monotonic()
    decoder = threading.Thread(target=run_decoder, name=f"sonder-decode-{job_key or 'job'}", daemon=True)
    decoder.start()

    model = None if callable(model_or_loader) else model_or_loader
    encode_started = None
    encode_queue_seconds = 0.0
    decode_lead_seconds = 0.0
    encoded_samples = 0
    halvings = 0
    used_threads = None
    eff_batch = batch_size
    monitor = None
    retry_stack = []

    try:
        while True:
            # Wait for ready audio BEFORE claiming the GPU queue so slow decode startup never blocks others.
            with cond:
                while not retry_stack and not has_work_locked() and not decode_done:
                    if stop_all():
                        raise EncodeCancelled()
                    cond.wait(0.25)
                if decode_error[0] is not None and not isinstance(decode_error[0], book_audio.DecodeCancelled):
                    raise decode_error[0]
                if stop_all():
                    raise EncodeCancelled()
                if not retry_stack and not has_work_locked() and decode_done:
                    break

            if encode_started is None:
                decode_lead_seconds = time.monotonic() - overall_started

            wait_q = time.monotonic()
            hold_ctx = queue.hold(job_key, stop_all) if queue is not None else nullcontext()
            with hold_ctx:
                encode_queue_seconds += time.monotonic() - wait_q
                if encode_started is None:
                    encode_started = time.monotonic()
                    if on_encode_start is not None:
                        on_encode_start()
                if model is None:
                    try:
                        with (admit() if admit is not None else nullcontext()):
                            model = model_or_loader()
                    except GateWaitStopped:
                        raise EncodeCancelled()
                torch = model.torch
                device_type = getattr(model.device, "type", model.device)
                on_cpu = str(device_type).startswith("cpu")
                if eff_batch is None:
                    eff_batch = encode_batch(device=device_type)
                if monitor is None and gpu_monitor is not None:
                    monitor = gpu_monitor()
                    if monitor is not None:
                        monitor.start()

                while True:
                    if stop_all():
                        raise EncodeCancelled()
                    if retry_stack:
                        group = retry_stack.pop()
                    else:
                        with cond:
                            while not has_work_locked() and not decode_done:
                                if stop_all():
                                    raise EncodeCancelled()
                                # Yield the GPU if our decode buffer ran dry while another job is waiting.
                                if queue is not None and queue.has_waiters():
                                    group = None
                                    break
                                cond.wait(0.25)
                            else:
                                if decode_error[0] is not None and not isinstance(decode_error[0], book_audio.DecodeCancelled):
                                    raise decode_error[0]
                                if stop_all():
                                    raise EncodeCancelled()
                                done_now = flush_completed_tracks_locked()
                                group = pop_batch_locked(eff_batch)
                        if group is None:
                            break  # Yield GPU and re-enter outer wait loop
                        for p in done_now:
                            finish_track(p)
                        if not group:
                            if decode_done:
                                break
                            continue

                    with cond:
                        waves = np.stack([
                            np.asarray(readers[p].read_slice(lo, hi), dtype=np.float32) / 32768.0
                            for p, _s, _e, lo, hi in group
                        ])
                    try:
                        parts, used_threads = _infer_batch(model, waves, group, admit, on_cpu, threads, used_threads)
                    except GateWaitStopped:
                        raise EncodeCancelled()
                    except Exception as error:
                        if not is_out_of_memory(error) or len(group) == 1:
                            raise
                        if model.device.type == "cuda":
                            torch.cuda.empty_cache()
                        half = len(group) // 2
                        retry_stack.extend([group[half:], group[:half]])
                        halvings += 1
                        continue

                    encoded_samples += waves.size
                    touched = set()
                    for p, chunk in parts:
                        touched.add(p)
                        if p not in handles:
                            idx = plans[p]["track"]["index"]
                            data, _ = emission_paths(emissions_dir, idx)
                            handles[p] = data.with_suffix(".f16.part").open("wb")
                        chunk.tofile(handles[p])
                        frames[p] = frames.get(p, 0) + len(chunk)

                    # Release spent part<r>.pcm files only behind every still-pending window for each touched track.
                    with cond:
                        done_now = []
                        for p in touched:
                            pending_los = [item[3] for g in retry_stack for item in g if item[0] == p]
                            if ready[p]:
                                pending_los.append(ready[p][0][2])
                            safe_before = min(pending_los) if pending_los else max(0, readers[p].cursor - CONTEXT)
                            readers[p].release_before(safe_before)
                            if (not finished[p] and not ready[p]
                                    and not any(item[0] == p for g in retry_stack for item in g)
                                    and readers[p].is_final and decoded_meta[p] is not None):
                                done_now.append(p)
                    for p in done_now:
                        finish_track(p)
                    if on_progress is not None:
                        on_progress(group[-1][0], group[-1][2])

                if decode_done and not retry_stack:
                    with cond:
                        done_now = flush_completed_tracks_locked()
                        still_left = has_work_locked()
                    for p in done_now:
                        finish_track(p)
                    if not still_left:
                        break
    except BaseException:
        stop_event.set()
        with cond:
            cond.notify_all()
        raise
    finally:
        stop_event.set()
        with cond:
            cond.notify_all()
        decoder.join()
        gpu_util = None
        if monitor is not None:
            monitor.stop()
            gpu_util = monitor.mean()
        for handle in handles.values():
            handle.close()
        for reader in readers:
            reader.close_all()

    if decode_error[0] is not None:
        raise decode_error[0]

    now = time.monotonic()
    encode_wall = (now - encode_started) if encode_started is not None else 0.0
    total_wall = now - overall_started
    total_samples = sum(r.final_samples or 0 for r in readers)
    overlap = max(0.0, decode_elapsed[0] + encode_wall - total_wall)
    stats = {
        "encodeSeconds": encode_wall,
        "decodeLeadSeconds": decode_lead_seconds,
        "decodeSeconds": decode_elapsed[0],
        "encodeQueueSeconds": encode_queue_seconds,
        "overlapSeconds": overlap,
        "pipelined": True,
        "encodedAudioSeconds": encoded_samples / 16000,
        "audioSeconds": total_samples / 16000,
        "realtime": (total_samples / 16000 / encode_wall) if encode_wall else None,
        "batch": eff_batch,
        "oomHalvings": halvings,
        "threads": used_threads,
    }
    if gpu_util is not None:
        stats["gpuUtilization"] = gpu_util
    return stats
