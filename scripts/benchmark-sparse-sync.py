#!/usr/bin/env python3
"""Benchmark the real BookJobs lifecycle in a disposable media root, never a worker service."""
import argparse
import json
import os
import re
import resource
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))
from book_audio import probe_duration
from book_job import BookJobs, WorkerStages
from book_model import book_engine, book_model_name, SEW_D_TINY
from book_session import DiskBudget, SessionRegistry


def sentences_for(args):
    if args.sentences_json:
        rows = json.loads(Path(args.sentences_json).read_text(encoding="utf8"))
        if not isinstance(rows, list) or not rows:
            raise ValueError("--sentences-json must contain a nonempty array")
        return [{"id": str(row.get("id", i)), "section": int(row.get("section", 0)), "text": row["text"]}
                if isinstance(row, dict) else {"id": str(i), "section": 0, "text": str(row)}
                for i, row in enumerate(rows)]
    text = Path(args.text).read_text(encoding="utf8")
    if args.stop_before:
        text = text.split(args.stop_before, 1)[0]
    parts = [part.strip() for part in re.split(r"(?<=[.!?。！？])\s*", text) if part.strip()]
    return [{"id": str(i), "section": 0, "text": part} for i, part in enumerate(parts)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", required=True, help="Local audio file; it is read but never changed")
    parser.add_argument("--text", required=True, help="Plain text corresponding to the audio")
    parser.add_argument("--language", choices=("en", "de", "zh"), required=True)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--output", required=True, help="JSON report, including the full result map")
    parser.add_argument("--sentences-json", help="Use this exact array of sentence objects instead of splitting --text")
    parser.add_argument("--stop-before", help="Exclude this marker and the remainder of --text")
    parser.add_argument("--mode", choices=("sparse", "dense"), default="sparse")
    parser.add_argument("--model-root", help="Read-only model root containing models/ for the dense baseline or English GPU")
    parser.add_argument("--repeat", type=int, default=1, help="Number of jobs in one process (2 distinguishes warm inference)")
    parser.add_argument("--limit-seconds", type=float, help="Create an isolated short audio excerpt for smoke testing")
    args = parser.parse_args()
    if not 1 <= args.repeat <= 10:
        parser.error("--repeat must be 1 to 10")
    if args.mode == "dense" and args.language != "en":
        parser.error("the existing dense baseline supports English only")
    if args.limit_seconds is not None and args.limit_seconds <= 0:
        parser.error("--limit-seconds must be positive")
    os.environ["ALIGNMENT_CTC_DEVICE"] = args.device
    env = {**os.environ, "ALIGNMENT_SPARSE_SYNC": "1"}
    sentences = sentences_for(args)
    if not sentences:
        parser.error("the text has no sentences")
    with tempfile.TemporaryDirectory(prefix="sonder-sparse-bench-") as temporary:
        root = Path(temporary)
        media = root / "alignment"
        media.mkdir()
        if args.model_root:
            models = Path(args.model_root).resolve() / "models"
            if not models.is_dir():
                parser.error("--model-root must contain models/")
            (media / "models").symlink_to(models, target_is_directory=True)
        audio = Path(args.audio).resolve()
        if args.limit_seconds is not None:
            clip = root / "clip.wav"
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(audio), "-t", str(args.limit_seconds),
                            "-ac", "1", "-ar", "16000", "-y", str(clip)], check=True)
            audio = clip
        duration = probe_duration(audio)
        if not duration:
            raise RuntimeError("ffprobe could not determine the input duration")
        model_name = book_model_name(env)
        engine = book_engine(model_name)

        def dense_model():
            if model_name == SEW_D_TINY:
                from ctc_sewd import resident_sewd
                return resident_sewd(media)
            from ctc_acoustic import resident_model
            return resident_model(media)

        stages = WorkerStages(media, dense_model, device=args.device, env=env, engine=engine)
        jobs = BookJobs(media / "book-jobs", stages, SessionRegistry(DiskBudget(64 * 1024 ** 3)))
        runs = []
        try:
            for n in range(args.repeat):
                request = {"jobId": f"bench-{n}", "recordingId": "benchmark", "language": args.language,
                           "sentences": sentences, "tracks": [{"id": "audio", "audio": str(audio), "duration": duration}]}
                if args.mode == "sparse":
                    request["sparseSync"] = True
                elif args.language == "en":
                    request["language"] = "eng"
                start = time.monotonic()
                jobs.start(request)
                while True:
                    status = jobs.status(request["jobId"])
                    if status["state"] in ("done", "failed", "cancelled"):
                        break
                    time.sleep(.25)
                if status["state"] != "done":
                    raise RuntimeError(f"BookJobs {status['state']}: {status.get('error')}")
                result = jobs.result(request["jobId"])
                runs.append({"wallSeconds": time.monotonic() - start, "sentenceCount": len(sentences),
                             "peakKiB": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                             "coverage": len(result["intervals"]) / len(sentences), "result": result})
        finally:
            jobs.shutdown()
        report = {"mode": args.mode, "language": args.language, "device": args.device,
                  "audioSeconds": duration, "runs": runs}
        Path(args.output).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
        print(json.dumps({"output": args.output, "audioSeconds": duration,
                          "runs": [{"wallSeconds": r["wallSeconds"], "coverage": r["coverage"],
                                    "outcome": r["result"]["outcome"],
                                    "stats": r["result"].get("stats")} for r in runs]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
