"""Run sparse alignment inside the existing whole-book job and resource budget."""
from contextlib import nullcontext
import time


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

    # Load before decoding so an unavailable sparse model can fall back cleanly.
    queue = encode_queue(stages.device)
    try:
        with queue.hold(job.key, should_stop), gate():
            started = time.monotonic()
            model = sparse_recognizer.recognizer(language, stages.device, stages.media_folder, stages.env)
            job.timing("sparseModel", time.monotonic() - started)
    except (EncodeCancelled, GateWaitStopped):
        raise Stopped()
    stopped()
    job.update(state="decoding")
    tracks = job.request["tracks"]
    discard_partial(job.folder)
    session.claim_disk(folder_bytes(job.folder) + stages_state_bytes(job))
    started = time.monotonic()
    identities = [stages.track_identity(session, i, track) for i, track in enumerate(tracks)]
    del identities  # the digest also pins session.audio_versions for the final change check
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
    pcms = [np.memmap(job.folder / "tracks" / meta["pcm"], dtype="<i2", mode="r") for meta in metas]
    timeline, total = [], 0.
    for meta, track in zip(metas, tracks):
        duration = meta["samples"] / 16000
        timeline.append({"id": track["id"], "offset": total, "duration": duration})
        total += duration
    sentences = job.request["sentences"]
    started = time.monotonic()
    index = sparse_text.TextIndex(sentences, language)
    clock = sparse_text.speech_clock(pcms)
    job.timing("sparsePrepare", time.monotonic() - started)
    stopped()
    job.update(state="encoding")
    job.progress(tracksTotal=len(tracks), tracksDecoded=len(tracks), tracksEncoded=0,
                 audioSecondsEncoded=0, audioSecondsTotal=int(total))
    anchors, attempted, located, retries, recognized = [], 0, 0, 0, 0.
    recent = []
    started = time.monotonic()

    def recognize(pcm, starts, length):
        nonlocal recognized
        stopped()
        clips = [np.asarray(pcm[round(a * 16000):round((a + length) * 16000)], dtype=np.float32) / 32768
                 for a in starts]
        try:
            with gate():
                rows = model.recognize(clips, language)
        except GateWaitStopped:
            raise Stopped()
        stopped()
        recognized += sum(len(clip) / 16000 for clip in clips)
        if len(rows) != len(clips):
            raise RuntimeError("Sparse recognition returned the wrong number of clips.")
        return rows

    try:
        with queue.hold(job.key, should_stop):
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
                    rows = recognize(pcm, starts, 6.)
                    for a, words in zip(starts, rows):
                        absolute = [(word, track["offset"] + a + start, track["offset"] + a + end)
                                    for word, start, end in words]
                        points = index.locate(absolute)
                        attempted += 1
                        if not points and a + 9 <= duration:
                            # A short, shifted retry catches a boundary or pause without guessing a position.
                            retries += 1
                            again = recognize(pcm, [a + 3], 6.)[0]
                            absolute = [(word, track["offset"] + a + 3 + start, track["offset"] + a + 3 + end)
                                        for word, start, end in again]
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
    except EncodeCancelled:
        raise Stopped()
    job.timing("sparseRecognize", time.monotonic() - started)
    candidates = located
    anchors = sparse_text.increasing_anchors(anchors)
    located = len(anchors)
    for i, track in enumerate(tracks):
        if file_version(track["audio"]) != session.audio_versions[i]:
            raise RuntimeError("Audio changed during sparse alignment.")
    stopped()
    job.update(state="finishing")
    started = time.monotonic()
    mapped = sparse_text.intervals(sentences, index, anchors, clock, timeline) if located >= 2 else []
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
                        "located": located, "candidateClips": candidates, "retries": retries, "recognizedSeconds": recognized,
                        "audioSeconds": total}}
    job.timing("sparseFinish", time.monotonic() - started)
    with job.lock:
        result["stageTimings"] = dict(job.state.get("stageTimings", {}))
    stopped()
    write_reserved(job, session, job.folder / "result.json", result, should_stop)
    for pcm in pcms:
        pcm._mmap.close()
    for i in range(len(metas)):
        session.drop_decoded(i)


def stages_state_bytes(_job):
    from book_job import STATE_BYTES
    return STATE_BYTES
