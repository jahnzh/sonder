# Sparse whole-book reading sync

Sparse sync is a reversible, opt-in whole-book path for new English, German and
Mandarin jobs. It is not an instruction to rebuild existing maps. Set both
`ALIGNMENT_BOOK_JOBS=1` and `ALIGNMENT_SPARSE_SYNC=1` on the server, and set
`ALIGNMENT_SPARSE_SYNC=1` on each provisioned worker. Both flags default off.
The server stores the sparse choice with the job generation: a restart or a
later server flag change does not change the worker request for an existing
job. Existing maps and their IDs remain in use. Preparing a map again keeps
its previous map under the existing publication guard; a result that is empty
or more than two percentage points worse does not replace it.

The worker detects the language from the ebook text, including German or
Mandarin text tagged English. An English/German or English/Mandarin metadata
conflict can be prepared when sparse sync is enabled; the worker still needs
matching speech.
Other detected or explicitly tagged languages are unsupported. A sparse job
that cannot establish reliable matches reports a text mismatch and leaves the
passages unsynced rather than extrapolating over the book. The reading map and
intervals have the existing shape, including per-track times. Client APIs do
not need a new map format.

## Provisioning

Provision the worker's existing environment before enabling the flag:

```sh
/path/to/worker/env/bin/pip install -r worker/requirements-sparse.txt
```

The optional requirements keep `faster-whisper==1.2.1`, accept CTranslate2
4.8.4 and 4.8.5, and add RapidFuzz, pypinyin and OpenCC. Existing
`requirements-book.txt` supplies transformers 4.56.2. FFmpeg and ffprobe are
still required. Model files must be on the host before a job starts; inference
never downloads them. Set these paths in the worker environment:

- `ALIGNMENT_SPARSE_WHISPER_MODEL`: a local CTranslate2 model directory for
  `Systran/faster-whisper-tiny`, revision
  `d90ca5fe260221311c53c58e660288d3deb8d356`. It supplies Mandarin on CUDA
  and all three languages on CPU.
- `ALIGNMENT_SPARSE_GERMAN_MODEL`: a local transformers model directory for
  `aware-ai/wav2vec2-base-german`, revision
  `f1281a7f49d0c6c7fbaac6fc3448ba6acee4e504`. It supplies German on CUDA.
- English CUDA uses the worker's existing verified Wav2Vec2 Base checkpoint in
  `MEDIA_ROOT/alignment/models/ctc/`.

For a new model directory, an operator with network access can use
`huggingface_hub.snapshot_download` with the repository and exact revision
above and an explicit `local_dir`. Place the completed directory on the worker
and set the corresponding absolute path; do not point the job at a repository
name and expect a download. Confirm the CTranslate2 CUDA libraries match that
host's CUDA installation before turning the flag on. On WSL, the worker's
`LD_LIBRARY_PATH` must include the NVIDIA library directories installed in
its Python environment and `/usr/lib/wsl/lib`; PyTorch CUDA working alone does
not establish that CTranslate2 can load its CUDA libraries. The current Modal
image has only the dense English model. A sparse job can use it when the text
verifies as English and the recording is tagged English, under the existing
budget and zero-net-spend guards; uncertain or non-English sparse jobs stay on
the local pool, including its CPU fallback. Dense jobs retain their existing
cloud eligibility and the same spending guards.

On CUDA the worker tries the language's specialist model, then local Whisper;
if CUDA Whisper cannot load, it tries CPU Whisper. CPU uses Whisper. If no
sparse model can load, English uses the existing dense whole-book pipeline,
including the CPU SEW-D Tiny path. German or Mandarin instead fails that host
with a reason so the pool can try another; it must not run English dense CTC on
a different language. If CUDA inference fails after loading, the worker drops
that attempt's anchors and starts recognition again with local CPU Whisper.
If CPU Whisper also fails or is unavailable, English may use dense alignment;
other languages fail the host and can try the next one. Cancellation wins over
fallback. Decoding errors follow the usual job failure and host failover path.
The old window endpoints are unchanged.

Between clips, the worker compares the text distance with nearby speaking rates
on a pause-aware speech clock. A bridge that lacks support is left unsynced;
the worker may try one additional six-second midpoint clip for it. Each recognition
pass gets one midpoint per two anchors in the initial increasing chain, up to
2,048 probes. Failed clips and new matches never increase the budget. Gaps
up to 60 seconds come first, then those with more sentence starts (six or
more tie). Ties are spread across the book. A match must fall between both
anchors in text and time. Each resulting bridge still needs local support.

## Coverage and operation

The worker decodes on the same container timeline and within the same disk
budget as dense jobs. It starts with six-second clips 15 seconds apart, and
moves toward 30-second spacing after at least three of four recent clips match.
It retries uncertain clips shifted by three seconds. Unique text matches from
word times form an increasing chain; Mandarin can retry text matching in pinyin.
Within nearby anchors the clock discounts pauses, and a complete sentence is
mapped only inside a supported range. Longer gaps, edges, reordered or omitted
passages and unreliable edition differences can remain unmapped. Consequently,
coverage and timing agreement must be measured on the intended books before
activation; recognition success on a sample is not a timing quality guarantee.

The `coverage`, unsynced passages and publication guard are the ordinary
server values. A finished sparse job also carries `sparseResult` with language,
backend, clips, located clips, retries, recognized seconds and total audio
seconds. `stageTimings` separates model load, decoding, preparation,
recognition and finishing. For compatibility with older clients and to avoid
automatic map churn, the existing whole-book `engine` field keeps the host's
dense engine identity; `sparseResult.model` identifies the actual sparse
backend. Its absence on a job with `sparseSync` means it fell back to dense or
has not completed.

The dense acoustic and emission caches remain intact and are still used by
dense jobs. Sparse jobs do not populate or reuse those dense emissions: a
worker restart resumes the request but repeats its sparse decoding and
recognition. Cancellation and resource admission use the existing session,
encode queue, window gate and disk budget.

To stop selecting sparse sync for new generations, set
`ALIGNMENT_SPARSE_SYNC=0` on the server. Keep `ALIGNMENT_BOOK_JOBS=1` to use
the existing dense whole-book path, including SEW-D Tiny on CPU. Jobs already
planned sparse retain that choice. To prevent those jobs from using sparse
recognition too, disable the flag on the workers; an English job uses dense,
and a German or Mandarin job fails over or reports the unavailable capability.
Existing published maps are not removed by either flag. Follow the ordinary
worker update and deployment runbooks when applying configuration changes.

## Isolated benchmark

Run from a checkout on an authorized benchmark host. Choose a private scratch
`TMPDIR`, pass local audio and text, and write the report to scratch. This calls
real `BookJobs` and `WorkerStages`, including decode, recognition, text
matching and result fetch; it does not call a running service, use its port or
write its job/cache directories.

```sh
TMPDIR=/path/to/scratch \
ALIGNMENT_SPARSE_WHISPER_MODEL=/path/to/local/whisper-tiny \
/path/to/worker/env/bin/python scripts/benchmark-sparse-sync.py \
  --audio /path/to/en.mp3 --text /path/to/en.book --language en --device cpu \
  --repeat 2 --output /path/to/scratch/en-sparse.json
```

Use `--language de` or `--language zh`; use `--device cuda` with the German
model environment variable or with `--model-root /path/to/alignment` for the
existing English Base `models/` directory. `--sentences-json` accepts an array
of `{id, section, text}` objects, or strings, to use exactly the same sentence
IDs and boundaries as another comparison. `--stop-before` cuts the input text
at a marker when no sentence file is given. `--limit-seconds` makes a short
scratch audio excerpt for a smoke test; leave it off for a whole-book measure.

For the English dense baseline, use `--mode dense --model-root
/path/to/alignment` with a read-only local `models/` tree. On CPU the default
is SEW-D Tiny; `ALIGNMENT_BOOK_MODEL=wav2vec2-base` selects Base. The report
contains each complete result, sentence coverage, stage times and elapsed wall
time from job start through result fetch. The first repeat includes model load;
later repeats keep the resident model warm but still decode and build a map.
Compare timing against independent references as well as coverage: neither
coverage alone nor warm recognition time establishes accuracy or job latency.
