# Credit-limited Modal GPU fallback (#1001)

Sonder can optionally fall back to a serverless Modal GPU Sandbox for whole-book alignment when your local GPU (`wsl`) is offline, disabled, or failed, before falling back to local CPU (`lisa`).

**Default:** off (`ALIGNMENT_MODAL_ENABLED` unset). Passage locating and ebook-candidate probes always stay local.

## Routing order (whole-book jobs only)

1. **Local GPU (`wsl`)** — Always tried first. If local GPU is healthy and busy, the job waits for it rather than spending cloud credits.
2. **Modal GPU (`modal`, opt-in)** — Used only when no local GPU can take the job (offline, unhealthy, disabled, stuck, or failed this job), and only if all billing, workspace, budget, concurrency, and size guards pass.
3. **Local CPU (`lisa`)** — Preserved on every Modal error, refusal, misconfiguration, billing check failure, timeout, or exhausted budget.

## Sparse reading sync

A generation created with [sparse sync](SPARSE_READING_SYNC.md) retains that choice across restarts.
Modal supports English sparse sync using the same pinned CUDA Wav2Vec2 Base checkpoint as dense jobs,
RapidFuzz and the adaptive midpoint probes from #1049. German, Mandarin and uncertain sparse jobs stay local.
Every new upload requires a dedicated recording edition with a single explicit English language tag.
A missing, ambiguous or conflicting tag, a shared edition or a series pack keeps the job local.
Catalogue release links retain only one language and ASIN matches can come from shared torrent names.
Neither those links nor manual links, duration, titles or ebook text can establish spoken language.
Sparse jobs also require English ebook metadata and text. Routing leaves metadata unchanged.

A new sparse sandbox requires a managed protocol 1 selector with `sparseSync: "adaptive-en-v1"`.
Missing, incompatible or dense-only selectors send sparse jobs to the local pool before billing or upload.
The image ID checked at admission is the one used for creation. The sandbox fails if sparse recognition
is unavailable. The server rejects dense or incompatible replies even on reconnect and retains the existing
local recovery path. Dense generations omit the flag and retain bootstrap and managed image support.
Remote completion stays resumable until the server validates and stores the map. It checks sentence IDs,
sections, track IDs and time bounds against the request before acknowledging a result. Failed audio
removal fails the job and triggers another cleanup attempt before sandbox destruction.

## Spend protection (defense in depth)

Modal's Starter plan includes **$30/month** in free compute credits, and requires a payment method for GPUs. Sonder layers account-level and server-level safeguards so cloud fallback fails closed rather than incurring out-of-pocket charges:

1. **Modal account controls (required before enabling)**
   - Create or use a dedicated **Starter** workspace.
   - In Modal billing settings (`https://modal.com/settings`), set:
     - **Net spend limit:** `$0` (hard cap on charges above free credits; do not enable Modal fallback if Modal will not accept `$0`).
     - **Usage budget:** `$25/month` (safety buffer below the `$30` free allowance to absorb billing reporting lag).
2. **Explicit server attestation & workspace lock**
   - `ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1` records the owner's confirmation. The billing API used by Sonder reports usage and charges. It does not expose the configured [workspace spend limit](https://modal.com/docs/guide/budgets). Verify the $0 limit in the dashboard before setting this flag and after any plan or billing change. Only Modal can enforce it across the workspace.
   - `ALIGNMENT_MODAL_WORKSPACE=<workspace>` must match the live workspace returned by Modal's `WorkspaceNameLookup` RPC before every job.
3. **Live billing verification before every job**
   - Sonder queries Modal's `WorkspaceBillingSummary` for the current UTC billing month before reserving a run.
   - Fails closed if the RPC fails, times out, returns unparseable values, or covers the wrong billing period.
   - Immediately halts Modal fallback if `billedCost > 0` (any non-zero net billed spend).
4. **Hard caps and local SQLite ledger (`alignment_modal_runs`)**
   - Sonder defaults to `$20` per UTC month when the setting is missing or blank. Set `ALIGNMENT_MODAL_MONTHLY_CAP_USD=30` to allow the full `$30` in total usage, including spend already metered this month. An explicit value must be a decimal amount from `0.50` through `30`. Invalid values disable fallback.
   - The maximum leaves no buffer below the Starter allowance. Keep the workspace’s zero net spend limit in place. A lower provider budget can still stop work sooner. This setting changes only Sonder’s admission check and preserves all reservations and holds.
   - Each job atomically reserves its worst-case runtime cost (`timeoutSeconds * conservativeGpuRate`) inside SQLite before creating a Sandbox, and keeps finished runs from the last 15 minutes added to Modal's `meteredCost` to cover billing aggregation lag.
   - If creation, reconnection, or shutdown is uncertain, Sonder counts the entire reservation against the monthly budget and holds a concurrency slot for 30 minutes from the failure. When a hold takes the last available slot, books go to Lisa. The billing lag buffer starts when the hold expires. A run or hold spanning two UTC months counts in full against both months.
   - GPU selection is restricted to a pinned allowlist (`T4`, `L4`, `A10G`, `L40S`; default `L4`), concurrency is bounded (`1..10`, default `10`, matching Modal Starter's GPU container limit; also set `ALIGNMENT_PARALLEL_BOOKS` to admit multiple books at once), runtime is bounded (`60..1800s`, default `900s`), idle timeout is bounded (`60..600s`, default `180s`), and cloud retries are disabled (at most one Modal attempt per job per round).
5. **Temporary cloud data & orphan cleanup**
   - Sandboxes run with `blockNetwork: true` using a pre-published image carrying the SHA-256-verified Wav2Vec2 Base weights under `/opt/sonder-models`.
   - Audio and ebook text are staged only into the Sandbox's ephemeral `/tmp/sonder-job` directory (no persistent Modal Volume). The runner deletes uploaded audio as soon as `result.json.gz` is written, wipes all temporary files on exit, and Sonder terminates the Sandbox immediately upon reading the result, on cancel/pause, on timeout, or during startup orphan cleanup (`reapOrphanModalRuns`).

## Safe setup steps (owner activation)

For updates use the [release runbook](ALIGNMENT_RELEASE.md). Once selected, the persistent image ID takes precedence over the bootstrap name for new jobs. Reconnected jobs keep their original Sandbox.

1. In the Modal dashboard, configure your dedicated Starter workspace with a **$0 net spend limit** and **$25 usage budget**.
2. Authenticate locally (never paste tokens into chat or commit them):
   ```bash
   modal token new
   ```
   Or create a workspace token pair (`MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET`) for the container's `.env`.
3. Build and publish the pinned GPU worker image once (contains PyTorch 2.8.0+cu128, ffmpeg, Sonder's `worker/*.py`, the compiled Rust Viterbi kernel `libsonder_viterbi.so`, and the verified Wav2Vec2 Base weights — no user media):
   ```bash
   ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1 \
   ALIGNMENT_MODAL_WORKSPACE=<your-starter-workspace> \
   ALIGNMENT_MODAL_ENVIRONMENT=<environment> \
   DATA_DIR=/absolute/path/to/sonder/data \
   npm run deploy:workers -- --target modal --revision HEAD --apply
   ```
4. Add the opt-in settings to `.env` (requires `ALIGNMENT_POOL_ENABLED=1` and `ALIGNMENT_BOOK_JOBS=1`):
   ```env
   ALIGNMENT_MODAL_ENABLED=1
   ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1
   ALIGNMENT_MODAL_WORKSPACE=<your-starter-workspace>
   MODAL_TOKEN_ID=ak-...
   MODAL_TOKEN_SECRET=as-...
   # Optional bounded tuning:
   # ALIGNMENT_MODAL_GPU=L4
   # ALIGNMENT_MODAL_MONTHLY_CAP_USD=20
   # ALIGNMENT_MODAL_TIMEOUT_SECONDS=900
   # ALIGNMENT_MODAL_IDLE_TIMEOUT_SECONDS=180
   # ALIGNMENT_MODAL_MAX_CONCURRENT=10
   # ALIGNMENT_PARALLEL_BOOKS=10
   # ALIGNMENT_MODAL_MAX_UPLOAD_MIB=1536
   # ALIGNMENT_MODAL_MAX_AUDIO_HOURS=48
   # ALIGNMENT_MODAL_APP=sonder-alignment
   # ALIGNMENT_MODAL_IMAGE=sonder-alignment-worker:latest
   ```
5. Verify via the admin pool status endpoint (`GET /api/alignments/pool?fresh=1`): inspect the `modal` object to confirm `ready: true`, `billedCostUsd: 0`, and your expected `workspace` and `remainingUsd`.
