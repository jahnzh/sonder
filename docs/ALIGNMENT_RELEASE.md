# Alignment development and releases

Sonder and its alignment workers share a repository so one PR can exercise both ends of a protocol change. They release independently. A merge, a green check, a benchmark and an app deployment each leave the pool and Modal untouched. A worker-only change needs no app deployment. A change to the selector or drain protocol needs the matching server deployed once before using it.

| Owner | Responsibility |
| --- | --- |
| sonder | Web, API, Android, job scheduling, stored maps, compatibility and app deployment |
| sonder-alignment | Worker implementation, CPU and CUDA paths, Modal image, comparative evidence and individual worker releases |
| devops-ci | FIFO dispatcher, check hosts, nightly runner, status and report delivery |
| homelab-admin | SSH and proxy access, service unit, environment, model and dependency provisioning, private storage and recovery |

Coordinate a wire change with both Sonder owners. Keep old requests valid, add optional fields first, deploy the reader of a new field first and remove support only after rollback versions are retired. See `server/alignment-book-worker.ts`, `worker/align.py`, `worker/book_job.py` and `tests/alignment-release.test.ts`. The worker returns sentence IDs, track IDs and times in seconds. The API owns validation, publication and map retention.

## CI

Use Node 24 and `npm ci`. Run `git fetch origin main`, then `npm run ci:targets -- HEAD` for the plan. Use `npm run ci:run <sha>` for the land check. `npm run ci:run -- --level full <sha>` checks all targets and the full browser suite. The default land browser set stays Chromium smoke where a browser is needed.

| Changed paths | Additional work beyond the existing build and Node units |
| --- | --- |
| Documentation alone | No Python or browser stage |
| Web page, component, style or public asset | Web browser and Android |
| Known catalogue or chat server code | Web/API |
| Android, Capacitor and Android release scripts | Android |
| CPU SEW-D or GPU monitor | CPU or WSL and Modal respectively, with contract tests |
| Modal builder, runner or server adapter | Modal and API contracts |
| Other worker implementation, worker tests or release tooling | Worker suites and server contracts |
| Shared worker HTTP, book job, model, result, alignment, reader, schema or map code | Both app platforms and workers |
| CI, build configuration, unknown paths, empty diff or full nightly | All targets |

`scripts/check-local-support.mjs` takes the union over both sides of renames and deletions against the merge base with origin/main. Missing Git information fails setup. The dispatcher keeps its existing queue, disk guards and host configuration. `SONDER_CI_HOST_CONFIG` points to an alternate JSON file and `SONDER_CI_HOSTS` narrows eligible hosts. The selected host must declare an absolute `workerPython` for worker plans and `android: true` for Android (JDK 21 and SDK 35, default `~/Android/Sdk`). The tracked configuration qualifies lisa for both. Keep those keys in the installed nightly configuration. A plan with no qualified host fails.

The SSH and Deck runners check the retrieved report against the dispatch SHA, base, level, targets and stages before reporting success. A moving base invalidates the receipt. Missing, failed or skipped probe receipts for any selected worker target fail the aggregate. See `selection`, `workerChecks.results`, `stages` and the per-stage logs in `check-report.json` and its directory. No per-target GitHub jobs are needed. The normal status context is `ci/ssh`. Signing and APK publication stay separate. `scripts/check-android.sh` syncs the built assets in the disposable checkout and runs debug Java compilation and unit tests.

Python discovery stays in `tests/0-worker-python.test.ts`. Selected worker checks share the full offline suite, including Modal cancellation, image import and synthetic output, budget and fallback tests. The CPU and CUDA contract probes run according to the plan. CI hides the GPU. A simulated CUDA route cannot establish device performance. lisa's lightweight interpreter lacks torch. Retain a real device qualification on WSL before claiming hardware results.

## Release and rollback

Run from a trusted checkout on the production coordinator with Python 3.12+ and the same user that owns the mounted data directory. Use an approved, tested commit. The following commands only print plans and never contact a target.

```sh
npm run deploy:workers -- --target lisa --revision HEAD --dry-run
npm run deploy:workers -- --target wsl
npm run deploy:workers -- --target modal
npm run deploy:workers -- --target all --rollback
```

For a live release set `DATA_DIR` to the absolute host directory mounted at `/app/data` that contains `sonder.db`. Use one target first. These examples change that target.

```sh
export DATA_DIR=/absolute/path/to/sonder/data
sha=$(git rev-parse HEAD)
npm run deploy:workers -- --target lisa --revision "$sha" --apply
npm run deploy:workers -- --target lisa --rollback --apply
```

Replace lisa with wsl or modal as needed. Explicit `all` attempts lisa, wsl and modal independently, including the cloud build if authorized. A failure exits nonzero after the other targets finish. It never undoes a different target's success. Apply requires a revision or rollback. A dry run resolves Git only and makes no health or capacity claim.

### Pool

1. The coordinator locks one target under `DATA_DIR/worker-releases`. Its `.desired` file records the requested commit. A fresh `.drain` nonce fences new leases and UI restarts, even forced restarts. The single serving process acknowledges only after existing leases and restarts finish. The acknowledgement supplies the configured pool SSH target and health URL. Run with the production SSH aliases and access to lisa's allowed proxy. An offline host, busy worker or missing acknowledgement leaves the fence in place.
2. The release verifies both the server-facing route and host loopback, including revision, readiness of CTC and book jobs, model, slots, CPU float32 on lisa or CUDA float16 on WSL, active requests, stuck state, held slots, jobs and resume state. Retained job folders counted in health can delay release. Wait for normal cleanup. Never delete jobs to pass this gate.
3. Under a second lock in `~/sonder-ctc-worker`, a unique staging directory receives the Git archive. The installed Python checks imports, model readiness, synthetic sparse maps and, on WSL, a real CUDA float16 operation. The updater leaves the unit, environment, PYTHONPATH, credentials, weights, dependencies, media and job state intact. Changes to requirements fail closed. Coordinate dependency migrations separately. The installer and its service-only mode can rewrite worker.env and belong only in provisioning.
4. The candidate moves outside temporary storage before switching. Linux exchanges both code directories atomically, then restarts the existing user service. A failed local or proxy check triggers an exchange back and restart of the old code. The coordinator writes `.observed` at proxy verification, saves current and previous revisions, protocol, model, slots and a digest of selected nonsecret settings in `<target>.json`, then removes the drain. Keep the previous Git commit and host backup available. A rollback requalifies the previous commit and refuses a changed configuration fingerprint.
5. After a failure or lost connection leave the target drained. Compare the records to loopback and proxy health and inspect the user unit log privately. Wait for any release process to finish. Restore the previous configuration with homelab-admin if it drifted. If a reverse exchange fails, the previous code stays outside temporary cleanup under `worker.bak-*`. Keep the fence, confirm no release is active, and compare the backup REVISION to the last known-good SHA. With homelab-admin, stop the user unit while idle, move the failed worker directory aside, rename the matching backup to `worker`, restart the unit and verify both health paths. A successful automatic rollback leaves the rejected candidate under `worker.failed-*`. Rerun with an explicit known-good revision to verify and clear the fence. A failed attempt never advances the last-good file. The old updater is read-only.

### Modal

Follow [spend controls](MODAL_FALLBACK.md) first. Use the authenticated Modal Python environment, explicitly set `ALIGNMENT_MODAL_WORKSPACE`, `ALIGNMENT_MODAL_ENVIRONMENT` and the matching app name, and confirm the account limits before setting `ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1`. Never put tokens in arguments. Build and storage can incur cost. The runtime Sandbox ledger guards jobs separately.

The release builds the committed allowlist in isolation, checks file hashes, the native kernel, pinned weights and synthetic dense and adaptive English sparse results during build, publishes a revision tag, then resolves the published image and checks its immutable ID. The atomic selector in `worker-releases/modal.json` binds the ID to the workspace, environment, app, revision, protocol and manifest. Each new Sandbox reads it. Running Sandboxes retain their IDs. An invalid selector fails through the existing CPU fallback. This command never enables Modal, launches a GPU Sandbox or changes spend policy.

Before the first managed release, the server still uses its configured bootstrap name. Preserve a verified bootstrap deployment independently. The first managed release has no managed predecessor. From the second distinct release, `--target modal --rollback --apply` selects the prior verified ID without rebuilding. Keep both images available. A successful build checks packaging only. Verify real GPU quality separately under authorized spend limits.

### Qualifying a sparse Modal image

Deploy the matching server first. Keep production Modal disabled during initial qualification.
Independently confirm the dedicated workspace, environment, app and provider budget in the dashboard.
Verify the provider enforces a $0 net spend limit and reports zero billed spend. Check remaining credits
after metered usage, reporting lag, outstanding reservations and holds. Confirm that credits cover the
image build and storage, including retained rollback images, as well as the test runtime. Stop if any
cost, coverage or limit is uncertain. Get separate authorization for build, storage and test usage.
The builder has a 30-minute timeout. The runtime reservation covers neither build nor storage.
Use the reviewed revision and the independent Modal release command in an isolated test data directory
with a fixture database. Preserve the previous selector and image. A dry run only prints the plan.

For one authorized smoke test use an isolated server with a single generated English speech recording
(about two minutes, under 5 MiB), a dedicated English-tagged edition, matching synthetic ebook, one L4, 4 vCPU, 16 GiB, concurrency one
and a 300-second timeout. This reserves $0.125 at Sonder’s conservative $1.50/hour rate.
Exercise normal admission with no local GPU in the fixture pool. Check the immutable ID, sparse English
CUDA diagnostics, mapped sentence IDs, track bounds and timing against the generated reference,
termination and final ledger charge. Stop on any fallback, billing uncertainty or mismatch.
Before enabling production, qualify full-book timing and coverage independently under a separate approval.

To roll back, disable Modal and let existing sandboxes terminate under their original IDs.
Use the verified predecessor command above where available. With no predecessor leave Modal disabled
until a known-good release is selected. A dense-only selector keeps sparse jobs local. Preserve holds,
ledger history and published maps throughout.

## Reproducible benchmark

Use the check Python environment on PATH with ffmpeg, NumPy and the text dependencies in `tests/worker/requirements-check.txt`. Run `npm run benchmark:alignment` for generated English, German and Mandarin WAV cases through BookJobs and deterministic recognition. This checks the pipeline without inference, network or private media. The synthetic reference has 40 sentences at three-second intervals. `--device cuda` exercises routing with the same fake recognizer. Resources for synthetic cases are process high-water marks.

Real inference is opt-in. Use a worker environment with local pinned models as described in [sparse sync](SPARSE_READING_SYNC.md). Use a private directory **outside the checkout**. Each of `hive`, `krabat`, `short`, `difficult` and `multilingual` contains a single local file named `audio`, `sentences.json` with stable id, section and text, and `language` containing en, de or zh. Use the exact same audio and cut across versions. Choose a short excerpt, a known mismatch or long gap, and a non-English recording for the last three. Set `MODEL_ROOT` to the directory containing models/ where needed.

```sh
npm run benchmark:alignment -- --private "$CASES" --case hive --save stock
npm run benchmark:alignment -- --private "$CASES" --case hive --baseline stock
npm run benchmark:alignment -- --private "$CASES" --save control
npm run benchmark:alignment -- --private "$CASES" --baseline control
```

Run the first of each pair on the baseline checkout, then the second on the candidate. Use separate labels for device, tuning and cold-run repetitions. `--mode dense` supports English. Outputs record schema, commit when available, worker source digest, device, versions and thread settings. Input hashes must match. Saved baselines contain private maps, created exclusively with restricted permissions. Keep them and logs private. The report gives coverage, gained and lost IDs as counts, wall seconds and process peak RSS in KiB on Linux. It excludes GPU memory, child processes and model caches outside the process.

Start and end shifts compare maps on common IDs. Optional `base.ref` uses the existing independent reference format, one JSON array of `[sentenceId, "start" or "end", seconds]` triples per line. Common-set absolute errors and errors on gains and losses are separate. Missing evidence produces null. Percentiles use nearest rank. Never label map agreement as timing accuracy.

The [56-row screen](research/lisa-speech-screen.csv) comes from `perf/lisa-speech` at `66a4fcd5`. Its full Hive controls mapped 17,071 sentences (74.45%). Ten CPU threads held the intervals fixed and reduced cold time from 1,109.60 to 397.25 seconds. SEW-D reached 80.70% but gained 3,280 and lost 1,849. ONNX gained 1,284 and lost 1,369. Wav2Vec2 Base decoded 180 independent windows (seed 3070). Across all variants the shared 321 starts and 337 ends gave stock p95 disagreements of 1.97 and 1.83 seconds. CTC proxies favor clear speech and share assumptions with SEW-D. These historical observations are neither thresholds nor human labels. See also [the wider alignment experiments](ALIGNMENT_BENCHMARK.md).
