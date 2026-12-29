"""Build and publish the pinned Modal GPU image for Sonder whole-book fallback (#1001).

Run once by the owner after setting a $0 net spend limit and $25 usage budget on a dedicated Modal Starter
workspace and authenticating with `modal token new`:

    ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1 \
    ALIGNMENT_MODAL_WORKSPACE=<workspace> \
    npm run deploy:workers -- --target modal --revision HEAD --apply

The published image contains only the pinned PyTorch/torchaudio CUDA stack, ffmpeg, Sonder's worker modules,
and the SHA-256-verified Wav2Vec2 Base weights under `/opt/sonder-models`. No user media is ever included.
"""
import argparse
import hashlib
import json
import re
import shlex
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
    "sparse_job.py",
    "sparse_text.py",
    "sparse_recognizer.py",
)


NATIVE_VITERBI_FILES = (
    "native-viterbi/Cargo.toml",
    "native-viterbi/Cargo.lock",
    "native-viterbi/src/lib.rs",
)


def build_image(worker_dir):
    import modal

    worker_dir = Path(worker_dir).resolve()
    required = WORKER_FILES + NATIVE_VITERBI_FILES
    missing = [name for name in required if not (worker_dir / name).is_file()]
    if missing:
        raise FileNotFoundError(f"Missing worker files for Modal image: {', '.join(missing)}")

    image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("ffmpeg")
        .pip_install("numpy==1.26.4", "psutil==7.1.3", "rapidfuzz==3.14.3")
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
            "ALIGNMENT_SPARSE_SYNC": "1",
            "ALIGNMENT_BOOK_MODEL": "wav2vec2-base",
            "ALIGNMENT_BOOK_NATIVE_VITERBI": "1",
            "ALIGNMENT_BOOK_ALIGN_WORKERS": "4",
        })
    )
    for name in required:
        image = image.add_local_file(str(worker_dir / name), f"/worker/{name}", copy=True)
    # Compile the pinned Rust Viterbi kernel (worker/native-viterbi) in a single self-cleaning layer so runtime
    # Sandboxes load libsonder_viterbi.so in <1ms with zero JIT overhead and no toolchain left in the image.
    image = image.run_commands(
        "set -eu; "
        "apt-get update && apt-get install -y --no-install-recommends curl ca-certificates build-essential; "
        "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.88.0; "
        "export PATH=\"$HOME/.cargo/bin:$PATH\"; "
        "PYO3_PYTHON=\"$(command -v python3)\" cargo build --release --locked --manifest-path /worker/native-viterbi/Cargo.toml; "
        "cp /worker/native-viterbi/target/release/libsonder_viterbi.so /tmp/libsonder_viterbi.so; "
        "rm -rf /worker/native-viterbi/target /root/.cargo /root/.rustup; "
        "mkdir -p /worker/native-viterbi/target/release; "
        "mv /tmp/libsonder_viterbi.so /worker/native-viterbi/target/release/libsonder_viterbi.so; "
        "apt-get purge -y --auto-remove curl build-essential && rm -rf /var/lib/apt/lists/*; "
        "ALIGNMENT_BOOK_NATIVE_VITERBI=1 python3 -c "
        "\"import numpy as np, book_align; "
        "assert book_align.kernel_name() == 'rust', book_align.kernel_name(); "
        "em = np.zeros((4, 3), dtype=np.float32); "
        "tok = np.array([1, 2], dtype=np.int32); "
        "first = np.array([0], dtype=np.int64); "
        "last = np.array([2], dtype=np.int64); "
        "skip = np.array([0.0], dtype=np.float64); "
        "_, starts, ends = book_align.viterbi(em, tok, first, last, 0, 1, 0.0, skip, kernel='rust'); "
        "assert len(starts) == 1 and len(ends) == 1; "
        "print('Verified Rust Viterbi kernel in Modal image.')\""
    )
    # Bake the pinned SHA-256-verified Wav2Vec2 Base weights into the image so runtime Sandboxes run with blockNetwork=True.
    return image.run_commands(
        "MEDIA_ROOT=/opt/sonder-models python3 -c "
        "\"from pathlib import Path; import urllib.request; "
        "from ctc_acoustic import CHECKPOINT, checkpoint_path, verify_checkpoint; "
        "p = checkpoint_path(Path('/opt/sonder-models/alignment')); "
        "p.parent.mkdir(parents=True, exist_ok=True); "
        "tmp = p.with_suffix(p.suffix + '.part'); "
        "url = f'https://download.pytorch.org/torchaudio/models/{CHECKPOINT}'; "
        "urllib.request.urlretrieve(url, tmp); "
        "verify_checkpoint(tmp); tmp.replace(p); verify_checkpoint(p)\""
    )


def release_image(image, folder, revision):
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("invalid revision")
    hashes = {name: hashlib.sha256((folder/name).read_bytes()).hexdigest()
              for name in WORKER_FILES + NATIVE_VITERBI_FILES}
    check = (
        "from pathlib import Path; import hashlib, os, modal_book_runner, rapidfuzz, sparse_job, sparse_text; "
        "assert os.environ['ALIGNMENT_SPARSE_SYNC'] == '1'; "
        "assert [sparse_job.refinement_budget(n) for n in (1, 2406, 100000)] == [0, 1203, 2048]; "
        f"assert all(hashlib.sha256(Path(n).read_bytes()).hexdigest() == h for n,h in {hashes!r}.items())"
    )
    # Exercise both result paths without starting a Sandbox or using private inputs.
    test = (folder.parent/"tests/worker/test_modal_book_runner.py").read_text()
    manifest = hashlib.sha256(json.dumps([revision, hashes], sort_keys=True).encode()).hexdigest()
    return image.run_commands(
        "python3 -c " + shlex.quote(check),
        "python3 -c " + shlex.quote(test)
        + " ModalBookRunnerTests.test_happy_path_writes_gzipped_result_and_wipes_temporary_audio ModalBookRunnerTests.test_sparse_image",
        f"echo {revision} > REVISION",
    ), manifest


def main(argv=None):
    parser = argparse.ArgumentParser(description="Publish the pinned Sonder Modal alignment worker image.")
    parser.add_argument("--release", required=True)
    parser.add_argument("--app", default=os.environ.get("ALIGNMENT_MODAL_APP", "sonder-alignment"))
    parser.add_argument("--image", required=True)
    parser.add_argument("--environment", default=os.environ.get("ALIGNMENT_MODAL_ENVIRONMENT") or None)
    args = parser.parse_args(argv)

    if not re.fullmatch("[0-9a-f]{40}", args.release) or args.image != "sonder-alignment-worker:" + args.release:
        parser.error("the image tag must be the full release commit")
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
    # Fail closed: verify the authenticated workspace matches ALIGNMENT_MODAL_WORKSPACE before building anything.
    try:
        workspace = modal.Workspace.from_context()
        workspace.hydrate()
        actual = (workspace.name or "").strip()
    except Exception as error:  # noqa: BLE001
        print(f"Refusing to build: could not verify Modal workspace ({error}).", file=sys.stderr)
        return 2
    if not actual or actual != expected_workspace:
        print(
            f"Refusing to build: Modal token belongs to workspace '{actual or '<unknown>'}', "
            f"expected '{expected_workspace}'.",
            file=sys.stderr,
        )
        return 2

    app = modal.App.lookup(args.app, create_if_missing=True, environment_name=args.environment)
    image = build_image(Path(__file__).resolve().parent)
    image, manifest = release_image(image, Path(__file__).resolve().parent, args.release)
    image.build(app)
    image.publish(args.image, environment_name=args.environment)
    published = modal.Image.from_name(args.image, environment_name=args.environment)
    published.hydrate()
    if published.object_id != image.object_id:
        raise ValueError("published image id mismatch")
    print(json.dumps(dict(imageId=image.object_id, manifest=manifest, revision=args.release, sparseSync="adaptive-en-v1")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
