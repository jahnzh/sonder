"""Offline fixture and private BookJobs comparisons. Only aggregates go to stdout."""
import argparse
import importlib.metadata
import hashlib
import json
import math
import os
from pathlib import Path
import resource
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
CASES = ("hive", "krabat", "short", "difficult", "multilingual")


def fixture(device, language):
    # Same generated WAV, deterministic recognizer and real BookJobs as the worker regression suite.
    sys.path.insert(0, str(ROOT / "tests/worker"))
    from test_sparse_job import SparseJobTests
    prefix = {"eng": "The traveller remembers the extraordinary journey number",
              "deu": "Der Wanderer erinnert sich an die außergewöhnliche Reise Nummer",
              "zho": "今天早晨我们一起走过古老的街道看见故事编号"}[language]
    sentences = [{"id": f"p{i}", "section": 0, "text": f"{prefix} {i:05d}."} for i in range(40)]
    case = SparseJobTests()
    case.setUp()
    try:
        start = time.monotonic()
        result = case.run_book(language, sentences, device=device)
        if result["outcome"] != "mapped" or result["mapped"] <= 5 or not result["stats"]["sparse"]:
            raise ValueError("synthetic sparse job did not map")
        return dict(result=result, sentenceCount=40, wallSeconds=time.monotonic() - start,
                    peakKiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    finally:
        case.tearDown()


def mapping(run):
    rows = run["result"]["intervals"]
    data = {str(row["paragraphId"]): row for row in rows}
    if len(data) != len(rows) or not 0 < run["sentenceCount"] or len(data) > run["sentenceCount"]:
        raise ValueError("invalid sentence ids or count")
    if any(not 0 <= row["start"] < row["end"] < math.inf for row in rows):
        raise ValueError("invalid timing")
    return data


def errors(values):
    values = sorted(values)
    if not values:
        return None
    if not math.isfinite(values[-1]):
        raise ValueError("invalid reference")
    return dict(n=len(values), **{f"p{p}": round(values[math.ceil(len(values)*p/100)-1], 4)
                                 for p in (50, 95, 99, 100)})


def compare(base, candidate, refs):
    if base["sentenceCount"] != candidate["sentenceCount"]:
        raise ValueError("different sentence sets")
    a, b = mapping(base), mapping(candidate)
    shared = a.keys() & b.keys()
    def metrics(run, rows):
        return dict(mapped=len(rows), coverage=len(rows)/run["sentenceCount"],
                    wallSeconds=run["wallSeconds"], peakKiB=run.get("peakKiB"))
    report = dict(baseline=metrics(base, a), candidate=metrics(candidate, b),
                  gains=len(b.keys()-a.keys()), losses=len(a.keys()-b.keys()))
    for side in ("start", "end"):
        def error(rows, keys):
            return errors(abs(rows[str(k)][side]-t) for k, s, t in refs if s == side and str(k) in keys)
        report[side] = dict(shift=errors(abs(a[k][side]-b[k][side]) for k in shared),
                            baselineError=error(a, shared), candidateError=error(b, shared),
                            gainsError=error(b, b.keys()-a.keys()), lossesError=error(a, a.keys()-b.keys()))
    return report


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def private(folder, device, mode):
    audio, sentences = folder/"audio", folder/"sentences.json"
    language = (folder/"language").read_text().strip()
    identity = [digest(audio), digest(sentences), language]
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp)/"map.json"
        cmd = [sys.executable, str(ROOT/"scripts/benchmark-sparse-sync.py"), "--audio", str(audio),
               "--text", str(sentences), "--sentences-json", str(sentences), "--language", language,
               "--device", device, "--mode", mode, "--output", str(output)]
        if os.getenv("MODEL_ROOT"):
            cmd.extend(["--model-root", os.environ["MODEL_ROOT"]])
        subprocess.run(cmd, stdout=subprocess.DEVNULL, check=True)
        run = json.loads(output.read_text())["runs"][0]
        mapping(run)
        if mode == "sparse" and not run["result"].get("stats", {}).get("sparse"):
            raise ValueError("requested sparse benchmark fell back to dense")
        return identity, run


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private", type=Path)
    parser.add_argument("--case", choices=CASES)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--mode", choices=("sparse", "dense"), default="sparse")
    parser.add_argument("--save", help="new baseline label inside each private case")
    parser.add_argument("--baseline", default="baseline")
    args = parser.parse_args()
    if not args.private and (args.case or args.save or args.mode != "sparse"):
        parser.error("private case options require --private")
    for label in (args.save, args.baseline):
        if label and not label.replace("-", "").isalnum():
            parser.error("use alphanumeric labels")
    revision = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    code = hashlib.sha256()
    for file in sorted((ROOT/"worker").glob("*.py")):
        code.update(file.name.encode())
        code.update(file.read_bytes())
    packages = {}
    for name in ("numpy", "rapidfuzz", "faster-whisper", "ctranslate2", "torch", "transformers"):
        try:
            packages[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            continue
    tuning = {k: int(os.environ[k]) for k in ("OPENBLAS_NUM_THREADS", "ALIGNMENT_SPARSE_WHISPER_CPU_THREADS")
              if os.getenv(k, "").isdigit()}
    version = dict(schema=1, revision=revision or "archive", worker=code.hexdigest(), device=args.device,
                   mode=args.mode, packages=packages, tuning=tuning)
    for name in ([args.case] if args.case else CASES) if args.private else ("eng", "deu", "zho"):
        if args.private:
            folder = args.private.resolve()/name
            if folder.is_relative_to(ROOT):
                parser.error("keep private cases outside the checkout")
            identity, run = private(folder, args.device, args.mode)
            if args.save:
                with (folder/f"{args.save}.json").open("x") as file:
                    json.dump(dict(version=version, identity=identity, run=run), file)
                print(json.dumps(dict(case=name, saved=args.save, **version)))
                continue
            base = json.loads((folder/f"{args.baseline}.json").read_text())
            if base["identity"] != identity or base["version"]["schema"] != 1:
                raise ValueError("baseline inputs or schema differ")
            reference = folder/"base.ref"
            refs = [row for line in reference.read_text().splitlines() for row in json.loads(line)] if reference.exists() else []
            evidence = "independent-proxy" if refs else "none"
        else:
            run = fixture(args.device, name)
            refs = [[f"p{i}", side, (i+j)*3] for i in range(40) for j, side in enumerate(("start", "end"))]
            truth = [{"paragraphId": f"p{i}", "start": i*3, "end": (i+1)*3} for i in range(40)]
            base = dict(version="fixture-v1", run=dict(sentenceCount=40, wallSeconds=None, result=dict(intervals=truth)))
            evidence = "synthetic"
        print(json.dumps(dict(case=name, version=version, baselineVersion=base["version"], evidence=evidence,
                              **compare(base["run"], run, refs)), allow_nan=False))


if __name__ == "__main__":
    os.umask(0o077)
    main()
