"""Release a committed worker independently of the web application."""
import argparse
import fcntl
import io
import json
import os
from pathlib import Path
import re
import select
import shlex
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit
from urllib.request import urlopen
import uuid

import pool

ROOT = Path(__file__).resolve().parents[2]
TARGETS = ("lisa", "wsl", "modal")


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL)


def write(path, value):
    tmp = path.with_name(path.name + ".new")
    tmp.write_text(value)
    tmp.replace(path)


def acknowledged_route(route, nonce):
    if not isinstance(route, dict) or set(route) != {"nonce", "sshTarget", "workerUrl"}:
        raise ValueError("invalid acknowledgement")
    if not all(isinstance(value, str) for value in route.values()) or not re.fullmatch("[a-f0-9]{32}", route["nonce"]):
        raise ValueError("invalid acknowledgement fields")
    if route["nonce"] != nonce:
        return None
    host, url = route["sshTarget"], route["workerUrl"]
    if not re.fullmatch(r"(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*", host):
        raise ValueError("invalid SSH host")
    parsed = urlsplit(url)
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.port == 0
            or parsed.username is not None or parsed.query or parsed.fragment
            or any(c.isspace() or ord(c) < 32 or c == chr(92) for c in url)):
        raise ValueError("invalid worker URL")
    return host, url


def drain(state, target):
    marker = state/(target+".drain")
    ack = state/(target+".drain.ack")
    nonce = uuid.uuid4().hex
    write(marker, nonce)
    for _ in range(30):
        time.sleep(1)
        try:
            route = acknowledged_route(json.loads(ack.read_text()), nonce)
        except (FileNotFoundError, ValueError):
            continue
        if route and marker.read_text() == nonce:
            return marker, nonce, *route
    raise TimeoutError("server has not confirmed idle")


def proxy(url):
    with urlopen(url.rstrip("/")+"/health", timeout=8) as response:
        return json.load(response)


def release_pool(state, target, revision, config, archive):
    marker, nonce, host, url = drain(state, target)
    original = proxy(url)
    if not isinstance(original, dict) or not isinstance(original.get("bookJobs"), dict):
        raise ValueError("invalid proxy health")
    old = original.get("revision")
    before = dict(target=target, revision=old, model=original["bookJobs"].get("model"), slots=original.get("slots"))
    pool.healthy(original, **before)
    script = Path(__file__).with_name("pool.py").read_text()
    # The verification harness belongs to the deployer, including when rolling back to a pre-harness revision.
    script = "BENCHMARK = " + repr(Path(__file__).with_name("benchmark.py").read_text()) + "\n" + script
    command = shlex.join(["python3", "-B", "-c", script, target, revision, config, old])
    with subprocess.Popen(["timeout", "600", "ssh", "-oBatchMode=yes", "-oConnectTimeout=8", host, command],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        child.stdin.write(str(len(archive)).encode()+b"\n"+archive)
        child.stdin.flush()
        if not select.select([child.stdout], [], [], 540)[0]:
            child.stdin.close()
            raise TimeoutError()
        receipt = json.loads(child.stdout.readline())
        expected = dict(before, revision=revision)
        if (not isinstance(receipt, dict) or receipt.get("before") != before or receipt.get("after") != expected
                or not re.fullmatch("[a-f0-9]{64}", receipt.get("config", "")) or marker.read_text() != nonce):
            raise ValueError("wrong release")
        pool.healthy(proxy(url), **expected)
        write(state/(target+".observed"), json.dumps(dict(before=before, after=expected, config=receipt["config"])))
        child.stdin.write(b"commit\n")
        child.stdin.flush()
        if child.wait():
            raise RuntimeError("remote commit failed")
    record = dict(protocol=1, config=receipt["config"])
    return dict(current=dict(**expected, **record), previous=dict(**before, **record)), (marker, nonce)


def release_modal(archive, revision, prior, rollback):
    env = os.environ
    identity = dict(workspace=env["ALIGNMENT_MODAL_WORKSPACE"], environment=env["ALIGNMENT_MODAL_ENVIRONMENT"],
                    app=env.get("ALIGNMENT_MODAL_APP", "sonder-alignment"), protocol=1)
    if not all(identity.values()) or env.get("ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED") != "1":
        raise ValueError("Modal spend and workspace attestation required")
    if rollback:
        candidate = prior["previous"]
        if not re.fullmatch("im-[a-zA-Z0-9]+", candidate["imageId"]) or not re.fullmatch("[0-9a-f]{64}", candidate["manifest"]):
            raise ValueError("invalid previous release")
        if any(candidate[k] != v for k, v in identity.items()):
            raise ValueError("incompatible previous environment")
    else:
        with tempfile.TemporaryDirectory() as tmp:
            with tarfile.open(fileobj=io.BytesIO(archive)) as source:
                source.extractall(tmp, filter="data")
            # Only the builder's explicit file list enters the image. Never publish to latest.
            name = "sonder-alignment-worker:"+revision
            result = subprocess.run([sys.executable, "-I", "worker/modal_image.py", "--image", name,
                                     "--release", revision], cwd=tmp, capture_output=True, check=True, timeout=1800)
            evidence = json.loads(result.stdout.splitlines()[-1])
            if evidence["revision"] != revision or not re.fullmatch("im-[a-zA-Z0-9]+", evidence["imageId"]) or not re.fullmatch("[a-f0-9]{64}", evidence["manifest"]):
                raise ValueError("invalid builder evidence")
            candidate = dict(**identity, imageId=evidence["imageId"], revision=revision, manifest=evidence["manifest"])
            # Older committed builders can still publish dense-only images.
            if evidence.get("sparseSync") == "adaptive-en-v1":
                candidate["sparseSync"] = evidence["sparseSync"]
    return dict(current=candidate, previous=prior.get("current")), None


def release(state, target, requested, rollback):
    file = state/(target+".json")
    with (state/(target+".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        prior = json.loads(file.read_text()) if file.exists() else {}
        previous = prior.get("previous") if rollback else None
        if rollback and not previous:
            raise ValueError("no verified predecessor")
        revision = previous["revision"] if rollback else requested
        if not re.fullmatch("[0-9a-f]{40}", revision):
            raise ValueError("invalid revision")
        archive = git("archive", revision, "worker", "tests/worker/test_sparse_job.py", "tests/worker/test_modal_book_runner.py")
        write(state/(target+".desired"), revision)
        if target == "modal":
            record, marker = release_modal(archive, revision, prior, rollback)
        else:
            record, marker = release_pool(state, target, revision, previous["config"] if rollback else "", archive)
        if prior.get("current") == record["current"]:
            record["previous"] = prior.get("previous")
        write(file, json.dumps(record))
        if marker:
            path, nonce = marker
            if path.read_text() != nonce:
                raise ValueError("drain ownership changed")
            path.with_name(path.name + ".ack").unlink(missing_ok=True)
            path.unlink()
        print(target, "verified", revision)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=(*TARGETS, "all"), required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    version = parser.add_mutually_exclusive_group()
    version.add_argument("--revision")
    version.add_argument("--rollback", action="store_true")
    args = parser.parse_args()
    if args.apply and not (args.revision or args.rollback):
        parser.error("--apply requires --revision or --rollback")
    revision = git("rev-parse", "--verify", "--end-of-options", (args.revision or "HEAD")+"^{commit}").decode().strip()
    state = Path(os.getenv("DATA_DIR", "data"))/"worker-releases"
    if args.apply:
        if not state.is_absolute() or not (state.parent/"sonder.db").is_file():
            parser.error("point DATA_DIR at the server's absolute persistent data directory")
        state.mkdir(mode=0o700, exist_ok=True)
    failed = False
    for target in TARGETS if args.target == "all" else [args.target]:
        if not args.apply:
            print(target, "dry run", "previous verified release" if args.rollback else revision)
            continue
        try:
            release(state, target, revision, args.rollback)
        except Exception as error:
            # Never echo subprocess output, URLs, credentials or private health fields.
            print(target, "failed", type(error).__name__, "check release records and drain", file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main())
