"""Standalone Nano forced alignment benchmark. See docs/NANO.md for setup."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time
import urllib.request

ROOT = Path.home() / "sonder-replication" / "nano-trial"
REPO = "CohereLabs/cohere-transcribe-2.0-nano"
REV = "d99838e261282b5198596c33d7a106ca66230ff0"
DEMO = "https://huggingface.co/datasets/hf-internal-testing/dummy-audio-samples/resolve/main/bcn_weather.mp3"
DEMO_HASH = "47f2f8c2382b7b78fa7e8427a0fc7d33e8f997a0a9a9bc93c803eba218813130"
DEMO_TEXT = ("Yesterday it was, uh, 35 degrees in Barcelona, but today the temperature "
             "will go go down to minus, uh, 20 degrees.")


def run_on_device(force_cpu, available, run):
    """Only device failures warrant another attempt. Leave the except block before retrying."""
    if force_cpu:
        return run("cpu"), None
    try:
        if available():
            return run("cuda"), None
        reason = "CUDA unavailable"
    except RuntimeError as error:
        message = str(error).lower()
        device_errors = ("cuda out of memory", "cuda error", "cuda driver", "cuda initialization",
                         "cuda-capable device", "nvidia driver", "cublas", "cudnn", "cusparse")
        if not any(key in message for key in device_errors):
            raise
        reason = str(error).splitlines()[0].partition(". ")[0]
    print(f"{reason}. Running Nano on CPU.", file=sys.stderr, flush=True)
    return run("cpu"), reason


def sentence_intervals(reference, result):
    """Group reference tokens only when we can establish their indices without any guessing."""
    words = reference["words"]
    owners = reference["sentence_owners"]
    if len(owners) != len(words) or owners != sorted(owners) or set(owners) != set(range(128)):
        raise ValueError("Expected contiguous word ownership for 128 utterances.")
    missing = {word["index"] for word in result["unaligned_words"]}
    indices = [i for i in range(len(words)) if i not in missing]
    chunks = result["chunks"]
    if len(indices) != len(chunks) or any(words[i] != chunk["text"] for i, chunk in zip(indices, chunks)):
        raise ValueError("Nano tokens do not match the supplied word sequence.")
    skipped = {owners[i] for i in missing}
    intervals = {}
    for index, chunk in zip(indices, chunks):
        owner = owners[index]
        if owner in skipped:
            continue
        start, end = chunk["timestamp"]
        if not (0 <= start < end and math.isfinite(end)):
            raise ValueError("Invalid word interval.")
        intervals.setdefault(owner, dict(index=owner, start=start))["end"] = end
    return list(intervals.values())


def sample_files(args):
    if args.labelled:
        folder = args.labelled
        reference = json.loads((folder / "reference.json").read_text())
        if reference["sentence_count"] != 128 or not 0 < reference["duration"] <= 420:
            raise ValueError("Expected the 128-utterance labelled sample.")
        return folder / "timit.wav", " ".join(reference["words"]), reference["duration"], reference
    if args.audio:
        text = args.text.read_text(encoding="utf-8-sig").strip()
        if not text or len(text) > 5000:
            raise ValueError("Supply just the matching spoken words.")
        return args.audio, text, args.seconds, None
    audio = ROOT / "weather.mp3"
    if not audio.exists():
        if os.getenv("HF_HUB_OFFLINE") == "1":
            raise ValueError("Demo audio not cached. Run once online or supply your own clip.")
        with urllib.request.urlopen(DEMO, timeout=45) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != DEMO_HASH:
            raise ValueError("Demo checksum failed.")
        audio.write_bytes(data)
    if hashlib.sha256(audio.read_bytes()).hexdigest() != DEMO_HASH:
        raise ValueError("Cached demo checksum failed.")
    return audio, DEMO_TEXT, 30, None


def score_sample(reference, gold, result, processor, logits, mask, chunk_index):
    from gate_ctc import UNRELATED, score

    if reference["sentences"] != [row["text"] for row in gold["sentences"]]:
        raise ValueError("Reference and gold utterances differ.")
    timing = score(sentence_intervals(reference, result), gold["sentences"])
    unrelated = processor.align_word_timestamps(
        " ".join(UNRELATED), logits, mask, language="en", audio_chunk_index=chunk_index)
    return dict(timing=timing, unrelated_timed_words=len(unrelated["chunks"]),
                unrelated_error=unrelated["alignment_error"])


def measure(device, wave, text, args, processor, reference):
    import torch
    from transformers import AutoModelForSpeechSeq2Seq

    if device == "cpu":
        torch.set_num_threads(min(os.cpu_count() or 1, 4))
        dtype = torch.float32
    else:
        torch.cuda.reset_peak_memory_stats()
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16

    print(f"Loading Nano on {device} ({dtype})", flush=True)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(REPO, revision=REV, dtype=dtype).eval().to(device)
    times = []
    with torch.inference_mode():
        for _ in range(args.runs + 1):
            if device == "cuda":
                torch.cuda.synchronize()
            start = time.perf_counter()
            inputs = processor.apply_transcription_request(wave, language=args.language).to(device, dtype=dtype)
            features, mask = inputs["input_features"], inputs["attention_mask"]
            enc = model.model.encoder(features, attention_mask=mask, output_hidden_states=True)
            logits = model.get_alignment_logits(enc, features, mask)
            del enc
            result = processor.align_word_timestamps(
                text, logits, mask, language=args.language, audio_chunk_index=inputs["audio_chunk_index"])
            if device == "cuda":
                torch.cuda.synchronize()
            times.append(time.perf_counter() - start)
            print(f"Pass {len(times)} took {times[-1]:.3f}s", flush=True)

        report = dict(device=device, dtype=str(dtype), start_seconds=args.start, clip_seconds=len(wave) / 16000,
                      first_seconds=times[0], median_seconds=statistics.median(times[1:]), **result)
        if device == "cuda":
            report["peak_allocated_bytes"] = torch.cuda.max_memory_allocated()
        if reference:
            gold = json.loads((args.labelled / "gold.json").read_text())
            report.update(score_sample(reference, gold, result, processor, logits, mask, inputs["audio_chunk_index"]))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("audio", nargs="?", type=Path, help="local recording")
    parser.add_argument("text", nargs="?", type=Path, help="matching UTF-8 text")
    parser.add_argument("--labelled", type=Path, help="folder with timit.wav, reference.json and gold.json")
    parser.add_argument("--cpu", action="store_true", help="skip CUDA entirely")
    parser.add_argument("--start", type=float, default=0)
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument("--language", default="en")
    parser.add_argument("--runs", type=int, default=3, help="timed passes after warmup")
    parser.add_argument("--out", type=Path, help="create JSON with clip-relative times")
    args = parser.parse_args()
    if bool(args.audio) != bool(args.text) or (args.audio and args.labelled):
        parser.error("Pass audio and text together, --labelled alone, or neither for the demo.")
    if args.runs < 1 or not 0 < args.seconds <= 35 or not 0 <= args.start < math.inf:
        parser.error("Use positive runs, a nonnegative start and at most 35 seconds.")
    if not args.audio and (args.start or args.seconds != 30 or args.language != "en"):
        parser.error("Supply your own clip for a different start, length or language.")
    if args.out and (args.out.exists() or not args.out.parent.is_dir()):
        parser.error("Choose a new filename in an existing directory.")

    os.environ.update(HF_HOME=str(ROOT / "hf"), HF_HUB_DISABLE_TELEMETRY="1",
                      HF_HUB_DISABLE_XET="1", TOKENIZERS_PARALLELISM="false")
    ROOT.mkdir(parents=True, exist_ok=True)
    if args.labelled:
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "worker"))
    audio, text, duration, reference = sample_files(args)
    if not audio.is_file():
        parser.error("Expected a local audio file.")

    import imageio_ffmpeg
    import numpy as np
    import torch
    from transformers import AutoProcessor

    data = subprocess.check_output([
        imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-v", "error", "-ss", str(args.start),
        "-i", str(audio.resolve()), "-t", str(duration), "-map", "0:a:0", "-ac", "1",
        "-ar", "16000", "-f", "f32le", "pipe:1"])
    wave = np.frombuffer(data, dtype="<f4").copy()
    if len(wave) < 8000 or (reference and abs(len(wave) / 16000 - duration) > 0.01):
        parser.error("Audio too short or labelled sample incomplete.")
    processor = AutoProcessor.from_pretrained(REPO, revision=REV)
    report, reason = run_on_device(args.cpu, torch.cuda.is_available,
                                   lambda device: measure(device, wave, text, args, processor, reference))
    report["fallback"] = reason
    median = report["median_seconds"]
    print(f"{report['device']} median {median:.3f}s ({report['clip_seconds'] / median:.1f}x real time), "
          f"{len(report['chunks'])} timed, {len(report['unaligned_words'])} unaligned")
    if report["alignment_error"]:
        print(report["alignment_error"], file=sys.stderr)
    if reference:
        print(json.dumps(report["timing"]))
        print("Unrelated words timed", report["unrelated_timed_words"])
        if report["unrelated_timed_words"]:
            print("Mismatch test failed. Do not use these times to decide if a text matches the audio.")
    else:
        for chunk in report["chunks"][:10]:
            print("%7.2f - %7.2f  %s" % (*chunk["timestamp"], chunk["text"]))
    if args.out:
        with args.out.open("x", encoding="utf8") as out:
            json.dump(report, out, ensure_ascii=False, indent=2, allow_nan=False)


if __name__ == "__main__":
    main()
