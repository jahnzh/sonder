"""Run over SSH inside the installed pool directory. Only worker/ changes."""
import ctypes
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.request import urlopen


def healthy(data, target, revision, model, slots):
    device, precision = {"lisa": ("cpu", "float32"), "wsl": ("cuda", "float16")}[target]
    if (not isinstance(data, dict) or not isinstance(data.get("bookJobs"), dict)
            or not isinstance(data.get("ctc"), dict) or type(slots) is not int
            or model not in ("wav2vec2-base", "sew-d-tiny") or not isinstance(revision, str)
            or not re.fullmatch("[a-f0-9]{40}", revision)):
        raise ValueError("invalid health identity")
    book, ctc = data["bookJobs"], data["ctc"]
    if not (data["ready"] is True and data["revision"] == revision and
            type(data["slots"]) is int and data["slots"] == slots and 1 <= slots <= 16 and
            ctc["ready"] is True and ctc["device"] == device and ctc["precision"] == precision and
            book["ready"] is True and book["model"] == model and book["resuming"] is False and
            book["stuck"] == [] and data["busy"] is False and data["stuck"] is False and
            all(type(n) is int and n == 0 for n in (data["activeRequests"], book["jobs"], book["slotsHeld"]))):
        raise ValueError("health mismatch or busy")


def read_health():
    with urlopen("http://127.0.0.1:3012/health", timeout=5) as response:
        return json.load(response)


def exchange(other):
    # Linux renameat2(RENAME_EXCHANGE) keeps both directories intact, including the rollback copy.
    if ctypes.CDLL(None, use_errno=True).renameat2(-100, b"worker", -100, os.fsencode(other), 2):
        raise OSError(ctypes.get_errno(), "directory exchange failed")


def restart(expected):
    subprocess.run(["systemctl", "--user", "restart", "sonder-ctc-worker.service"], check=True, timeout=120)
    for _ in range(60):
        time.sleep(2)
        try:
            healthy(read_health(), **expected)
            return
        except (OSError, KeyError, TypeError, ValueError):
            continue
    raise RuntimeError("restart failed")


def switch(staged, before, after, verify):
    healthy(read_health(), **before)
    # Move the candidate outside TemporaryDirectory BEFORE the first exchange.
    # Once exchanged this path holds the running version, even on failed recovery.
    backup = Path("worker.bak-" + str(time.time_ns()))
    Path(staged).rename(backup)
    exchange(backup)
    try:
        restart(after)
        verify()
    except BaseException:
        exchange(backup)
        restart(before)
        healthy(read_health(), **before)
        backup.rename("worker.failed-" + str(time.time_ns()))
        raise


def settings():
    # No shell evaluation or exported values. Include unknown settings in the digest only.
    env = Path("worker.env").read_bytes()
    values = dict(line.split("=", 1) for line in env.decode().splitlines() if "=" in line)
    model = values.get("ALIGNMENT_BOOK_MODEL") or (
        "wav2vec2-base" if values.get("ALIGNMENT_CTC_DEVICE", "").startswith("cuda") else "sew-d-tiny")
    if model not in ("wav2vec2-base", "sew-d-tiny"):
        raise ValueError("unexpected model")
    bindings = {k: values.get(k) for k in (
        "ALIGNMENT_CTC_DEVICE", "ALIGNMENT_BOOK_MODEL", "ALIGNMENT_WORKER_SLOTS", "ALIGNMENT_SPARSE_SYNC",
        "ALIGNMENT_SPARSE_WHISPER_CPU_THREADS", "OPENBLAS_NUM_THREADS", "ALIGNMENT_SPARSE_WHISPER_MODEL",
        "ALIGNMENT_SPARSE_GERMAN_MODEL", "MEDIA_ROOT", "PYTHONPATH")}
    fingerprint = hashlib.sha256(json.dumps(bindings, sort_keys=True).encode()).hexdigest()
    return values, model, int(values.get("ALIGNMENT_WORKER_SLOTS", "1")), fingerprint


def main(target, revision, config, observed):
    os.umask(0o077)
    os.chdir(Path.home()/"sonder-ctc-worker")
    lock = open(".release.lock", "a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    original_env = Path("worker.env").read_bytes()
    values, model, slots, fingerprint = settings()
    if config and fingerprint != config:
        raise ValueError("configuration changed")
    old = Path("worker/REVISION").read_text().strip()
    if old != observed or not re.fullmatch("[0-9a-f]{40}", old):
        raise ValueError("unknown original revision")
    before = dict(target=target, revision=old, model=model, slots=slots)
    after = dict(before, revision=revision)
    healthy(read_health(), **before)
    with tempfile.TemporaryDirectory(dir=".") as tmp:
        stage = Path(tmp)
        size = int(sys.stdin.buffer.readline())
        with tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read(size))) as archive:
            for entry in archive:
                if entry.isfile():
                    archive.extract(entry, stage, filter="data")
        (stage/"scripts/alignment").mkdir(parents=True)
        (stage/"scripts/alignment/benchmark.py").write_text(BENCHMARK)
        candidate = stage/"worker"
        (candidate/"REVISION").write_text(revision+"\n")
        # Reject dependency changes until homelab-admin qualifies a compatible environment.
        def pins(folder):
            return {pin.name: pin.read_bytes() for pin in folder.glob("requirements*.txt")}
        if pins(candidate) != pins(Path("worker")):
            raise ValueError("dependency change requires qualification")
        python = Path("env/bin/python").absolute()
        env = {**os.environ, **values, "HF_HUB_OFFLINE": "1"}
        probe = "import align; assert align.health()['bookJobs']['ready']"
        if target == "wsl":
            probe += "; import torch; assert torch.ones(2, device='cuda', dtype=torch.float16).sum().item() == 2"
        subprocess.run([python, "-B", "-c", probe],
                       cwd=candidate, env=env, check=True, timeout=90, stdout=subprocess.DEVNULL)
        subprocess.run([python, "-B", stage/"scripts/alignment/benchmark.py", "--device",
                        "cpu" if target == "lisa" else "cuda"], env=env, check=True, timeout=120,
                       stdout=subprocess.DEVNULL)
        def verify():
            if Path("worker.env").read_bytes() != original_env:
                raise ValueError("concurrent configuration change")
            print(json.dumps(dict(before=before, after=after, config=fingerprint)), flush=True)
            # Commit only once the coordinator has verified the proxy and written its receipt.
            if sys.stdin.buffer.readline() != b"commit\n":
                raise ValueError("proxy verification failed")
        if Path("worker.env").read_bytes() != original_env:
            raise ValueError("configuration changed")
        switch(candidate, before, after, verify)


if __name__ == "__main__":
    main(*sys.argv[1:])
