"""Build and publish the pinned Modal GPU image for Sonder whole-book fallback (#1001).

Run once by the owner after setting a $0 net spend limit and $25 usage budget on a dedicated Modal Starter
workspace and authenticating with `modal token new`:

    ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1 \
    ALIGNMENT_MODAL_WORKSPACE=<workspace> \
    python3 worker/modal_image.py

The published image contains only the pinned PyTorch/torchaudio CUDA stack, ffmpeg, Sonder's worker modules,
and the SHA-256-verified Wav2Vec2 Base weights under `/opt/sonder-models`. No user media is ever included.
"""
import argparse
import os
import sys
from pathlib import Path

WORKER_FILES = (
    "book_align.py",
    "book_audio.py",
    "book_emissions.py",
    "book_encode.py",
    "book_job.py",
    "book_match.py",
    "book_model.py",
    "book_report.py",
    "book_session.py",
    "cpu_share.py",
    "ctc_acoustic.py",
    "ctc_cache.py",
    "ctc_candidates.py",
    "ctc_decode.py",
    "ctc_gpu.py",
    "ctc_path.py",
    "ctc_pipeline.py",
    "ctc_prefetch.py",
    "ctc_sewd.py",
    "ctc_validation.py",
    "deadline.py",
    "download_model.py",
    "modal_book_runner.py",
    "revision.py",
)


def build_image(worker_dir):
    import modal

    worker_dir = Path(worker_dir).resolve()
    missing = [name for name in WORKER_FILES if not (worker_dir / name).is_file()]
    if missing:
        raise FileNotFoundError(f"Missing worker files for Modal image: {', '.join(missing)}")

    image = (
        modal.Image.debian_slim(python_version="3.10")
        .apt_install("ffmpeg")
        .pip_install("numpy==1.26.4", "psutil==7.1.3")
        .pip_install(
            "torch==2.8.0+cu128",
            "torchaudio==2.8.0+cu128",
            extra_index_url="https://download.pytorch.org/whl/cu128",
        )
        .workdir("/worker")
        .env({
            "PYTHONUNBUFFERED": "1",
            "OMP_NUM_THREADS": "2",
            "OPENBLAS_NUM_THREADS": "2",
            "ALIGNMENT_CTC_DEVICE": "cuda",
            "ALIGNMENT_CTC_PRECISION": "float16",
            "ALIGNMENT_BOOK_MODEL": "wav2vec2-base",
        })
    )
    for name in WORKER_FILES:
        image = image.add_local_file(str(worker_dir / name), f"/worker/{name}", copy=True)
    # Bake the pinned SHA-256-verified Wav2Vec2 Base weights into the image so runtime Sandboxes run with blockNetwork=True.
    return image.run_commands(
        "MEDIA_ROOT=/opt/sonder-models python3 -c "
        "\"from pathlib import Path; import urllib.request, shutil; "
        "from ctc_acoustic import CHECKPOINT, checkpoint_path, verify_checkpoint; "
        "p = checkpoint_path(Path('/opt/sonder-models/alignment')); "
        "p.parent.mkdir(parents=True, exist_ok=True); "
        "tmp = p.with_suffix(p.suffix + '.part'); "
        "url = f'https://download.pytorch.org/torchaudio/models/{CHECKPOINT}'; "
        "urllib.request.urlretrieve(url, tmp); "
        "verify_checkpoint(tmp); tmp.replace(p); verify_checkpoint(p)\""
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description="Publish the pinned Sonder Modal alignment worker image.")
    parser.add_argument("--app", default=os.environ.get("ALIGNMENT_MODAL_APP", "sonder-alignment"))
    parser.add_argument("--image", default=os.environ.get("ALIGNMENT_MODAL_IMAGE", "sonder-alignment-worker:latest"))
    parser.add_argument("--environment", default=os.environ.get("ALIGNMENT_MODAL_ENVIRONMENT") or None)
    args = parser.parse_args(argv)

    if os.environ.get("ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED") != "1":
        print(
            "Refusing to build: confirm you have set a $0 net spend limit in Modal billing settings "
            "and export ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1.",
            file=sys.stderr,
        )
        return 2
    expected_workspace = (os.environ.get("ALIGNMENT_MODAL_WORKSPACE") or "").strip()
    if not expected_workspace:
        print("Refusing to build: set ALIGNMENT_MODAL_WORKSPACE to your dedicated Starter workspace.", file=sys.stderr)
        return 2

    import modal
    active_workspace = modal.config._profile
    # Verify the authenticated workspace matches ALIGNMENT_MODAL_WORKSPACE before building anything.
    client = modal.Client.from_env()
    lookup = client.stub.WorkspaceNameLookup(modal.api_pb2.Empty()) if hasattr(modal, "api_pb2") else None
    actual = (getattr(lookup, "username", "") or getattr(lookup, "workspace_name", "") or "").strip() if lookup else ""
    if actual and actual != expected_workspace:
        print(
            f"Refusing to build: Modal token belongs to workspace '{actual}', expected '{expected_workspace}' "
            f"(profile '{active_workspace}').",
            file=sys.stderr,
        )
        return 2

    app = modal.App.lookup(args.app, create_if_missing=True, environment_name=args.environment)
    image = build_image(Path(__file__).resolve().parent)
    built = image.build(app)
    built.publish(args.image, environment_name=args.environment)
    print(f"Published Modal alignment image '{args.image}' in app '{args.app}' (image_id={built.object_id}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
