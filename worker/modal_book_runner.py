"""Single-book alignment runner for an ephemeral Modal GPU Sandbox (#1001).

Runs Sonder's existing whole-book engine (`BookJobs` + `WorkerStages` + Wav2Vec2 Base on CUDA float16) inside
an isolated, network-blocked Sandbox with strict lifetime and cleanup bounds:
1. Waits for `/tmp/sonder-job/start.ready` after the server streams audio files and `request.json`.
2. Symlinks the image's read-only model weights into the temporary job media root (zero network downloads).
3. Executes the book job, mirroring `BookProgress` to `status.json` and respecting a hard wall-clock deadline
   plus an explicit `cancel` sentinel file.
4. Writes gzipped `result.json.gz`, immediately removes uploaded audio files, marks `status.json` as `done`,
   and waits briefly for `ack` before exiting and wiping all temporary files.
"""
import argparse
import gzip
import json
import os
import shutil
import sys
import time
from pathlib import Path

from book_job import BookJobs, WorkerStages, write_json
from book_model import WAV2VEC2_BASE, book_engine

STATUS_POLL_S = 1.0


def _write_gzip_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    payload = json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    with gzip.open(temporary, "wb", compresslevel=6) as out:
        out.write(payload)
    temporary.replace(path)


def _remove_audio(folder):
    """Fail closed on both reported errors and an incomplete recursive removal."""
    try:
        shutil.rmtree(folder)
    except FileNotFoundError:
        pass  # Absent directory or a race on one of its children. Verify below.
    except OSError:
        return False
    try:
        folder.lstat()
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return False


def _prepare_model_link(media_root, models_root):
    """Link pre-baked read-only model weights into the job's ephemeral media root."""
    src = Path(models_root) / "alignment" / "models"
    dst = Path(media_root) / "alignment" / "models"
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.is_symlink() or dst.exists():
        return
    if src.is_dir():
        dst.symlink_to(src, target_is_directory=True)


def _default_stages(media_root):
    # Modal fallback sandboxes are CUDA-only with pre-baked Wav2Vec2 Base weights.
    engine = book_engine(WAV2VEC2_BASE)
    device = os.environ.get("ALIGNMENT_CTC_DEVICE", "cuda")

    def loader():
        from ctc_acoustic import resident_model
        return resident_model(Path(media_root) / "alignment")

    from ctc_gpu import GpuMonitor
    return WorkerStages(Path(media_root) / "alignment", loader, device=device, gpu_monitor=GpuMonitor, engine=engine)


def _write_terminal_status(status_path, job_id, state, error=None, engine=None):
    payload = {"jobId": job_id, "state": state, "error": error}
    if engine:
        payload["engine"] = engine
    write_json(status_path, payload)


def _wait_for_start(work_dir, wait_start_seconds, poll_s=STATUS_POLL_S, clock=time.monotonic, sleep=time.sleep):
    ready = work_dir / "start.ready"
    cancel = work_dir / "cancel"
    deadline = clock() + max(1.0, float(wait_start_seconds))
    while clock() < deadline:
        if cancel.exists():
            return "cancelled"
        if ready.exists():
            return "ready"
        sleep(poll_s)
    return "timeout"


def run_modal_job(
    work_dir,
    models_root="/opt/sonder-models",
    wait_start_seconds=300.0,
    deadline_seconds=840.0,
    ack_wait_seconds=90.0,
    stages_factory=None,
    poll_s=STATUS_POLL_S,
    clock=time.monotonic,
    sleep=time.sleep,
):
    """Run one whole-book alignment job under `work_dir` and wipe all temporary data before returning."""
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    status_path = work_dir / "status.json"
    result_path = work_dir / "result.json.gz"
    cancel_path = work_dir / "cancel"
    ack_path = work_dir / "ack"
    request_path = work_dir / "request.json"
    audio_dir = work_dir / "audio"
    media_root = work_dir / "media"
    jobs = None
    job_id = "unknown"
    try:
        start_state = _wait_for_start(work_dir, wait_start_seconds, poll_s=poll_s, clock=clock, sleep=sleep)
        if start_state == "cancelled":
            _write_terminal_status(status_path, job_id, "cancelled", "Cancelled before start.")
            return 0
        if start_state != "ready":
            _write_terminal_status(status_path, job_id, "failed", "Timed out waiting for uploaded audio and request.")
            return 2

        request = json.loads(request_path.read_text(encoding="utf-8"))
        job_id = str(request.get("jobId") or "unknown")
        _prepare_model_link(media_root, models_root)
        stages = (stages_factory or _default_stages)(media_root)
        jobs = BookJobs(media_root / "alignment" / "book-jobs", stages, allow_dense_fallback=False)

        # start() may already report done. Only expose it after writing the result and deleting audio.
        jobs.start(request)
        deadline = clock() + max(1.0, float(deadline_seconds))
        last_written = None

        while True:
            if cancel_path.exists():
                jobs.cancel(job_id)
                _write_terminal_status(status_path, job_id, "cancelled", "Cancelled by server.", engine=stages.engine)
                return 0
            if clock() >= deadline:
                jobs.cancel(job_id)
                _write_terminal_status(
                    status_path, job_id, "failed",
                    f"Modal cloud job exceeded its {int(deadline_seconds)}s runtime limit.",
                    engine=stages.engine,
                )
                return 3

            current = jobs.status(job_id)
            state = current.get("state")
            if state == "done":
                result = jobs.result(job_id)
                _write_gzip_json(result_path, result)
                # Drop uploaded audio as soon as the result is written so temporary files live as briefly as possible.
                if not _remove_audio(audio_dir):
                    _write_terminal_status(status_path, job_id, "failed", "Uploaded audio cleanup failed.")
                    result_path.unlink(missing_ok=True)
                    return 1
                write_json(status_path, current)
                ack_deadline = clock() + max(0.0, float(ack_wait_seconds))
                while clock() < ack_deadline:
                    if ack_path.exists() or cancel_path.exists():
                        break
                    sleep(min(0.5, poll_s))
                return 0
            if state in ("failed", "cancelled"):
                write_json(status_path, current)
                return 0 if state == "cancelled" else 1

            snapshot = json.dumps(current, sort_keys=True, separators=(",", ":"))
            if snapshot != last_written:
                write_json(status_path, current)
                last_written = snapshot
            sleep(poll_s)
    except Exception as error:  # noqa: BLE001 - report terminal error cleanly for server fallback
        _write_terminal_status(status_path, job_id, "failed", f"{type(error).__name__}: {error}")
        return 1
    finally:
        if jobs is not None:
            try:
                jobs.shutdown()
            except Exception:  # noqa: BLE001
                pass
        # Retry after shutdown, even when the first removal failed. A persistent
        # failure requires sandbox destruction. Still clean the other private files.
        removed = _remove_audio(audio_dir)
        shutil.rmtree(media_root, ignore_errors=True)
        request_path.unlink(missing_ok=True)
        if not removed:
            _write_terminal_status(status_path, job_id, "failed", "Uploaded audio cleanup failed.")
            return 1


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run a single whole-book alignment inside a Modal Sandbox.")
    parser.add_argument("--work-dir", default="/tmp/sonder-job")
    parser.add_argument("--models-root", default="/opt/sonder-models")
    parser.add_argument("--wait-start-seconds", type=float, default=300.0)
    parser.add_argument("--deadline-seconds", type=float, default=840.0)
    parser.add_argument("--ack-wait-seconds", type=float, default=90.0)
    args = parser.parse_args(argv)
    return run_modal_job(
        work_dir=args.work_dir,
        models_root=args.models_root,
        wait_start_seconds=args.wait_start_seconds,
        deadline_seconds=args.deadline_seconds,
        ack_wait_seconds=args.ack_wait_seconds,
    )


if __name__ == "__main__":
    sys.exit(main())
