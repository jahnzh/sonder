"""Run sparse alignment inside the existing whole-book job and resource budget."""
from bisect import bisect_left, bisect_right
from contextlib import nullcontext
import time


class SparseInferenceFailed(RuntimeError):
    """Recognition failed after a model loaded; no partial map may be published."""


MAX_REFINEMENT_CLIPS = 2048


def refinement_budget(anchor_count):
    """One extra clip per pair of reliable anchors, at most 3h25m of speech."""
    return min(MAX_REFINEMENT_CLIPS, anchor_count // 2)


def refinement_clips(anchors, timeline, language, clock, limit, check, sampled=None, ranges=()):
    """Choose a bounded, distributed set of six-second clips inside unsafe bridges."""
    from sparse_text import bridge_plausible

    offsets = [track["offset"] for track in timeline]
    priorities = {}
    for i, (left, right) in enumerate(zip(anchors, anchors[1:])):
        check()
        start, end = left[-1][1], right[0][1]
        # A single midpoint can only split a bridge into two <=60 s bridges.
        if end - start <= 6.04 or end - start > 126 or bridge_plausible(left, right, language, clock):
            continue
        midpoint = (start + end) / 2
        track_index = bisect_right(offsets, midpoint) - 1
        options = []
        for t in range(max(0, track_index - 1), min(len(timeline), track_index + 2)):
            track = timeline[t]
            lo = max(start + .02, track["offset"])
            hi = min(end - .02, track["offset"] + track["duration"]) - 6.
            if lo <= hi:
                for shift in (0., -3., 3.):
                    at = min(hi, max(lo, midpoint - 3. + shift))
                    local = at - track["offset"]
                    seen = sampled[t] if sampled is not None else []
                    position = bisect_left(seen, local)
                    if (position == 0 or local - seen[position - 1] >= 1.) and \
                            (position == len(seen) or seen[position] - local >= 1.):
                        options.append((abs(at + 3. - midpoint), t, local))
        if options:
            _, t, at = min(options)
            # Prefer short gaps with several sentence starts. Cap the reward
            # so a missing chapter cannot crowd out ordinary narration.
            first = bisect_left(ranges, (left[-1][0],))
            last = bisect_left(ranges, (right[0][0],))
            priority = (end - start <= 60, min(6, last - first))
            priorities.setdefault(priority, []).append((i, t, at))

    chosen = []
    for priority in sorted(priorities, reverse=True):
        candidates = priorities[priority]
        count = min(limit - len(chosen), len(candidates))
        # Spread ties over the book, then restore audio order for batching.
        chosen.extend(candidates[(2 * i + 1) * len(candidates) // (2 * count)] for i in range(count))
        if len(chosen) == limit:
            break
    return sorted(chosen)


def run(stages, job, session, language, should_stop):
    import numpy as np
    import book_report
    import sparse_recognizer
    import sparse_text
    from book_audio import DecodeCancelled, decode_tracks, decode_workers, peak_bytes, plan_tracks
    from book_encode import EncodeCancelled, encode_queue
    from book_job import Stopped, discard_partial, write_reserved
    from book_session import folder_bytes
    from ctc_cache import file_version
    from deadline import GateWaitStopped

    def stopped():
        if should_stop():
            raise Stopped()

    def gate():
        return (stages.admission.hold_background(should_stop, on_wait=job.gate_wait)
                if stages.admission is not None else nullcontext())

    def load_model(device):
        stopped()
        try:
            with encode_queue(device).hold(job.key, should_stop), gate():
                started = time.monotonic()
                model = sparse_recognizer.recognizer(language, device, stages.media_folder, stages.env)
                job.timing("sparseModel", time.monotonic() - started)
        except (EncodeCancelled, GateWaitStopped):
            raise Stopped()
        except Exception:
            stopped()
            raise
        stopped()
        return model

    # Load before decoding so an unavailable sparse model can fall back cleanly.
    model = load_model(stages.device)
    stopped()
    job.update(state="decoding")
    tracks = job.request["tracks"]
    discard_partial(job.folder)
    session.claim_disk(folder_bytes(job.folder) + stages_state_bytes(job))
    started = time.monotonic()
    for i, track in enumerate(tracks):
        stopped()
        stages.track_identity(session, i, track)  # also pins audio_versions for the final change check
        stopped()
    try:
        plans = plan_tracks([{"index": i, "id": track["id"], "audio": track["audio"],
                              "duration": track.get("duration")} for i, track in enumerate(tracks)],
                            should_stop=should_stop)
        stages.reserve(job, session, should_stop, peak_bytes(plans))
        workers = min(decode_workers(stages.env), max(1, sum(len(p["ranges"]) for p in plans)))
        with stages.cpu.claim(workers):
            metas, _ = decode_tracks([plan["track"] for plan in plans], job.folder / "tracks", workers=workers,
                                     should_stop=should_stop, plans=plans,
                                     on_track=lambda meta: session.add_decoded(meta["index"], job.folder / "tracks" / meta["pcm"]))
    except DecodeCancelled:
        raise Stopped()
    job.timing("decode", time.monotonic() - started)
    stopped()
    pcms = []
    try:
        for meta in metas:
            stopped()
            pcms.append(np.memmap(job.folder / "tracks" / meta["pcm"], dtype="<i2", mode="r"))
        timeline, total = [], 0.
        for meta, track in zip(metas, tracks):
            duration = meta["samples"] / 16000
            timeline.append({"id": track["id"], "offset": total, "duration": duration})
            total += duration
        sentences = job.request["sentences"]
        started = time.monotonic()
        with stages.cpu.claim(1):
            index = sparse_text.TextIndex(sentences, language, should_stop)
            clock = sparse_text.speech_clock(pcms, should_stop=should_stop)
        job.timing("sparsePrepare", time.monotonic() - started)
        stopped()
        job.update(state="encoding")
        job.progress(tracksTotal=len(tracks), tracksDecoded=len(tracks), tracksEncoded=0,
                     audioSecondsEncoded=0, audioSecondsTotal=int(total))

        def model_device(active):
            device = getattr(active, "device", stages.device)
            device = str(getattr(device, "type", device))
            # The resident GPU model may say "cuda" while this host's queue is
            # keyed by "cuda:0"; keep the same device lease as dense jobs.
            return str(stages.device) if device.startswith("cuda") and str(stages.device).startswith("cuda") else device

        def collect(active):
            # Every attempt starts from nothing. If an inference fails, none of
            # its anchors, counters or recognition results enter the retry.
            anchors, attempted, located, retries, recognized = [], 0, 0, 0, 0.
            recent = []
            sampled = [[] for _ in timeline]

            def recognize(pcm, starts, length):
                nonlocal recognized
                stopped()
                clips = [np.asarray(pcm[round(a * 16000):round((a + length) * 16000)], dtype=np.float32) / 32768
                         for a in starts]
                device = model_device(active)
                cpu = (stages.cpu.claim(getattr(active, "cpu_threads", 2))
                       if device.startswith("cpu") else nullcontext())
                try:
                    with encode_queue(device).hold(job.key, should_stop), gate(), cpu:
                        rows = active.recognize(clips, language)
                    if len(rows) != len(clips):
                        raise RuntimeError("Sparse recognition returned the wrong number of clips.")
                except (Stopped, EncodeCancelled, GateWaitStopped):
                    raise Stopped()
                except Exception as error:
                    stopped()  # cancellation always wins over a model failure
                    raise SparseInferenceFailed(f"{active.name}: {error}") from error
                stopped()
                recognized += sum(len(clip) / 16000 for clip in clips)
                return rows

            for t, (pcm, track) in enumerate(zip(pcms, timeline)):
                cursor, duration = 0., track["duration"]
                # Start at 40% sampled (6 s in 15); use 20% after consistent anchors.
                while cursor + 6 <= duration:
                    stopped()
                    step = 30. if len(recent) >= 4 and sum(recent[-4:]) >= 3 else 15.
                    starts = []
                    while len(starts) < 4 and cursor + 6 <= duration:
                        starts.append(cursor)
                        cursor += step
                    sampled[t].extend(starts)
                    rows = recognize(pcm, starts, 6.)
                    for a, words in zip(starts, rows):
                        absolute = [(word, track["offset"] + a + start, track["offset"] + a + end)
                                    for word, start, end in words]
                        with stages.cpu.claim(1):
                            points = index.locate(absolute)
                        attempted += 1
                        if not points and a + 9 <= duration:
                            retries += 1
                            sampled[t].append(a + 3)
                            again = recognize(pcm, [a + 3], 6.)[0]
                            absolute = [(word, track["offset"] + a + 3 + start, track["offset"] + a + 3 + end)
                                        for word, start, end in again]
                            with stages.cpu.claim(1):
                                points = index.locate(absolute)
                        if points and (not anchors or points[0][1] > anchors[-1][-1][1]):
                            anchors.append(points)
                            located += 1
                            recent.append(1)
                        else:
                            recent.append(0)
                    job.progress(audioSecondsEncoded=min(int(total), int(track["offset"] + min(cursor, duration))),
                                 sparseClips=attempted, sparseLocated=located, sparseRetries=retries)
                job.progress(tracksEncoded=t + 1)
            # Plan once from the original chain. Failed clips and new
            # midpoints never add budget or trigger another round.
            candidates = located
            with stages.cpu.claim(1):
                anchors = sparse_text.increasing_anchors(anchors)
                for starts in sampled:
                    starts.sort()
                probes = refinement_clips(anchors, timeline, language, clock,
                                          refinement_budget(len(anchors)), stopped, sampled, index.ranges)
            inserted = {}
            cursor = 0
            while cursor < len(probes):
                stopped()
                track_index = probes[cursor][1]
                end = cursor + 1
                while end < len(probes) and end - cursor < 4 and probes[end][1] == track_index:
                    end += 1
                batch = probes[cursor:end]
                track = timeline[track_index]
                rows = recognize(pcms[track_index], [item[2] for item in batch], 6.)
                attempted += len(batch)
                retries += len(batch)
                for (gap, _, at), words in zip(batch, rows):
                    stopped()
                    absolute = [(word, track["offset"] + at + start, track["offset"] + at + finish)
                                for word, start, finish in words]
                    with stages.cpu.claim(1):
                        points = index.locate(absolute)
                    left, right = anchors[gap][-1], anchors[gap + 1][0]
                    clip_start = track["offset"] + at
                    if (points and left[0] < points[0][0] <= points[-1][0] < right[0]
                            and left[1] < points[0][1] <= points[-1][1] < right[1]
                            and clip_start <= points[0][1] <= points[-1][1] <= clip_start + 6.):
                        inserted[gap] = points
                        located += 1
                        candidates += 1
                job.progress(sparseClips=attempted, sparseLocated=located, sparseRetries=retries)
                cursor = end
            if inserted:
                anchors = [clip for i, anchor in enumerate(anchors)
                           for clip in ([anchor, inserted[i]] if i in inserted else [anchor])]
            return anchors, attempted, located, retries, recognized, candidates

        started = time.monotonic()
        gpu_failure = None
        try:
            collected = collect(model)
        except SparseInferenceFailed as error:
            job.timing("sparseRecognize", time.monotonic() - started)
            stopped()
            if not model_device(model).startswith("cuda"):
                raise sparse_recognizer.SparseUnavailable(f"Sparse inference failed: {error}") from error
            gpu_failure = str(error)

        if gpu_failure is not None:
            # A GPU failure can leave a partial chain. Start a new complete pass
            # with local CPU Whisper, never reusing the failed pass's anchors.
            # The except block has ended, so its traceback cannot retain the
            # failed GPU inference frames throughout the CPU retry.
            try:
                fallback = load_model("cpu")
                if not model_device(fallback).startswith("cpu"):
                    raise sparse_recognizer.SparseUnavailable("The fallback recognizer is not on the CPU.")
            except Stopped:
                raise
            except Exception as fallback_error:
                stopped()
                raise sparse_recognizer.SparseUnavailable(
                    f"Sparse GPU inference failed ({gpu_failure}); CPU fallback unavailable: {fallback_error}") from fallback_error
            model = fallback
            job.progress(sparseFallback=gpu_failure, tracksEncoded=0, audioSecondsEncoded=0,
                         sparseClips=0, sparseLocated=0, sparseRetries=0)
            started = time.monotonic()
            try:
                collected = collect(model)
            except SparseInferenceFailed as fallback_error:
                stopped()
                raise sparse_recognizer.SparseUnavailable(
                    f"Sparse GPU inference failed ({gpu_failure}); CPU fallback failed: {fallback_error}") from fallback_error
        job.timing("sparseRecognize", time.monotonic() - started)
        anchors, attempted, located, retries, recognized, candidates = collected
        with stages.cpu.claim(1):
            anchors = sparse_text.increasing_anchors(anchors)
        located = len(anchors)
        for i, track in enumerate(tracks):
            stopped()
            if file_version(track["audio"]) != session.audio_versions[i]:
                raise RuntimeError("Audio changed during sparse alignment.")
        stopped()
        job.update(state="finishing")
        started = time.monotonic()
        with stages.cpu.claim(1):
            mapped = sparse_text.intervals(sentences, index, anchors, clock, timeline, should_stop) if located >= 2 else []
            titles = book_report.section_titles(job.request.get("sections"))
            ids = {row["paragraphId"] for row in mapped}
            match = {"matches": bool(mapped), "locatedClips": located, "sampledClips": attempted}
            rows = [{"id": track["id"], "decodedSeconds": item["duration"],
                     "containerSeconds": meta["durationCheck"].get("containerSeconds"),
                     "differenceSeconds": meta["durationCheck"].get("differenceSeconds"),
                     "durationOk": meta["durationCheck"].get("ok"), "ranges": meta.get("ranges")}
                    for track, item, meta in zip(tracks, timeline, metas)]
            result = {"jobId": job.key, "engine": stages.engine, "recordingId": job.request.get("recordingId"),
                      "audioFingerprint": job.request.get("audioFingerprint"),
                      "outcome": "mapped" if mapped else "text_mismatch", "sentences": len(sentences),
                      "mapped": len(mapped), "intervals": mapped, "textMatch": match, "tracks": rows,
                      "unsyncedPassages": book_report.unsynced_passages(sentences, ids, titles),
                      "flags": book_report.flags(sentences, mapped,
                                                 [{"id": row["id"], "seconds": row["decodedSeconds"]} for row in rows], titles),
                      "stats": {"sparse": True, "language": language, "model": model.name, "clips": attempted,
                                "located": located, "candidateClips": candidates, "retries": retries,
                                "recognizedSeconds": recognized, "audioSeconds": total}}
        job.timing("sparseFinish", time.monotonic() - started)
        with job.lock:
            result["stageTimings"] = dict(job.state.get("stageTimings", {}))
        stopped()
        write_reserved(job, session, job.folder / "result.json", result, should_stop)
    finally:
        # CPU or dense fallback must not hold or reuse a failed pass's PCM.
        for pcm in pcms:
            pcm._mmap.close()
        for meta in metas:
            session.drop_decoded(meta["index"])


def stages_state_bytes(_job):
    from book_job import STATE_BYTES
    return STATE_BYTES
