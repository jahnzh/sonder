# Nano forced alignment trial

Nano times words you already know were spoken. It can return convincing times for an unrelated passage. Keep the existing reading-sync engines for discovery and validation. This experiment writes no maps, runs outside the worker pool and never sends recordings to a model service.

## On the configured hosts

On WSL or lisa, run the installed launcher. It sets `HF_HUB_OFFLINE=1` and forwards arguments to the checkout command below using the host’s isolated Python. WSL uses the CUDA environment for both devices. Lisa uses CPU-only wheels.

```sh
python3 ~/sonder-replication/nano-trial/try-nano.py
python3 ~/sonder-replication/nano-trial/try-nano.py --cpu
python3 ~/sonder-replication/nano-trial/try-nano.py excerpt.mp3 matching.txt --start 0 --seconds 20 --out times.json
python3 ~/sonder-replication/nano-trial/try-nano.py --labelled ~/sonder-replication/retire-279/media --runs 1
```

The first command runs an 11-second public demo. For a local excerpt supply the exact spoken words in UTF-8 and at most 35 seconds of audio. JSON includes the text and word times relative to the clip. Add `start_seconds` to get recording times. Choose a new output path and keep it private.

With no visible CUDA device the trial uses CPU float32 with up to four threads. On a CUDA runtime error such as running out of memory, it loads a fresh CPU model and retries once. Other errors propagate. Use `--cpu` to skip the GPU probe. The JSON fields `device` and `fallback` identify the final device and reason for automatic CPU selection. Fallback runs on the same machine. If WSL is off, run the command on lisa. The production pool has its [own host selection](CTC_WORKER_POOL.md).

## Reproduce from a checkout

Use an isolated Linux x86-64 environment with uv. Choose `cpu` for a CPU-only install or `cu128` for the WSL GPU with CPU fallback. The first run downloads the pinned Nano weights and checksum-verified demo. Keep the TorchAudio version paired with Torch for its forced alignment API.

```sh
backend=cpu
env="$HOME/sonder-replication/nano-trial/venv-$backend"
uv venv --python 3.12 "$env"
uv pip install --python "$env/bin/python" torch==2.8.0 torchaudio==2.8.0 --index-url "https://download.pytorch.org/whl/$backend"
uv pip install --python "$env/bin/python" transformers==5.27.0 numpy==2.3.5 'soundfile>=0.13' 'soxr>=0.5' imageio-ffmpeg==0.8.2
"$env/bin/python" -I scripts/alignment-replication/nano_trial.py
HF_HUB_OFFLINE=1 "$env/bin/python" -I scripts/alignment-replication/nano_trial.py --cpu
python3 -B -m unittest discover -s tests/worker -p test_nano_trial.py
```

## Measurements on 15 December 2026

The same 390.19 seconds of labelled speech on both hosts contain 128 utterances and 1,058 words. The trial passes the complete reference word sequence to Nano and uses sentence ownership to group predictions. It reads the independent sentence times only for scoring. The existing CTC timing scorer counts an incomplete sentence as missing.

| Device | Warm alignment | Audio seconds per second | Timed passes |
| --- | ---: | ---: | ---: |
| WSL RTX 3070 Ti, bfloat16 | 0.576 s | 678 | 3 |
| WSL CPU, CUDA hidden | 16.19 s | 24.1 | 2 |
| lisa Xeon E5-2470 v2 CPU | 67.71 s | 5.8 | 1 |

The table uses medians after a warmup, including feature extraction, encoder and forced alignment. It excludes model load, audio decoding and scoring. Timing varies with load. These are short-sample results for known text. They do not measure transcription or predict whole-book throughput. With GPU memory capped at 4% for the demo process, the CUDA allocation failed and the CPU retry timed all 21 words.

All three runs timed every word. On each device the median absolute sentence endpoint error was 20.2 ms, maximum 161.6 ms. Saved CTC section results on the same sample had 34.6 ms median and 194.3 ms maximum. Both meet the 250 ms sentence target. Nano also timed 67 words from the unrelated control on each device. The saved CTC results left that passage unsynced. The JSON `timing.passed` covers timing alone. Nano has no discovery check here and does not pass the full [CTC qualification](../worker/gate_ctc.py). Keep it limited to trusted excerpts.
