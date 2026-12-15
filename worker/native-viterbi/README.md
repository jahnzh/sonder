# Rust Viterbi trial (#996)

This standalone PyO3 extension implements the window kernel from `worker/book_align.py`.
It is disabled by default. Building it leaves the worker's normal kernel selection,
model and process pool unchanged.

## Run on Linux

Use Python 3.12 with its development headers, Rust 1.88 and a linker. From the repository
root, with an isolated Python environment active, run

```sh
python -m pip install numpy==2.2.6 numba==0.61.2
PYO3_PYTHON="$(command -v python)" cargo build --release --locked --manifest-path worker/native-viterbi/Cargo.toml
python tests/worker/test_native_viterbi.py -v
python tests/worker/test_native_viterbi.py --benchmark
ALIGNMENT_BOOK_NATIVE_VITERBI=1 python -m unittest discover -s tests/worker -p test_book_align.py -v
```

The last command runs the whole-book tests with Rust selected, including group
cuts, missing text, validation and reordered audio. For a trial worker, build in
its checkout and set `ALIGNMENT_BOOK_NATIVE_VITERBI=1` before starting it. Check
the job's `kernel` statistic for `rust`. With a missing or unloadable extension
the worker uses Numba if installed and otherwise NumPy. It checks the build once
per process, so restart the trial process after a rebuild. The extension lives
under `target/release/` and is excluded from Git and worker deployment archives.
A direct `book_align.viterbi(..., kernel="rust")` requires the extension and fails
if it is absent.

The native tests skip when the Linux extension is absent. The benchmark requires both
reference kernels and the extension. It uses the audit's synthetic emissions and
graph. It compares the final junction and both int64 vectors byte for byte on every
iteration. Tests also cover free and forced endings, ties, repeated labels, empty
sentences, skip chains and invalid arrays.

## Result on the audit machine

One process on the N150 with CPython 3.12.3, NumPy 2.2.6 and Numba 0.61.2,
3,000 frames, 1,134 tokens and 18 junctions. The median covers seven calls after
the first. Each call includes the Python boundary and output arrays. The Rust
extension took another 0.53 ms to load. The release build runs ahead of time.

| Kernel | First call, ms | Warm median, ms |
| --- | ---: | ---: |
| NumPy | 325.25 | 297.67 |
| Numba, without a compilation cache | 2,272.74 | 45.62 |
| Rust | 51.49 | 50.03 |

These measurements include the worker's kernel selection and array conversion.
A separate trial calling the extension directly measured 35.30 ms warm against
36.13 ms for Numba. Local load varied. Rust avoided first-call compilation and
showed no consistent warm speed advantage over Numba. Its traceback
buffers used 1,716,000 bytes for this window against 6,858,000 for the reference
kernels. These sizes come from the array dimensions and exclude scores, inputs
and process overhead.

The extension borrows C-contiguous float32 emissions, int32 token IDs, int64
sentence boundaries and float64 skip costs. It keeps the GIL during the call,
uses float64 scores and only replaces a predecessor on a strict improvement.
A token and its blank share four bits. Four junctions share one byte.

Before considering worker use, compare against cached Numba on WSL and lisa.
Replay labelled books through the mapping quality gates, compare full-job
stage times and peak memory, and check interruption latency and concurrent pool
starts. This synthetic test covers one window with precomputed emissions.
