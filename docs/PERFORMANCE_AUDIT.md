# Sonder performance audit and implementation

Measured 14–15 December 2026 against `de7a469` for [#992](https://github.com/jahnzh/sonder/issues/992). These are synthetic workloads on the N150 coordinator, with separate CPU trials on lisa. Server results are medians in milliseconds from Node 24.22.1. Fastify injection excludes network time. Other work on the machine varied between runs.

## Server

| Operation | Before | After |
| --- | ---: | ---: |
| Idle scheduler, 24 completed maps | 245.5 | 0.12 |
| One ebook summary, 24 maps | 242.9 | 1.27 |
| Activity alignment load and report, 24 maps | 162.7 | 2.24 |
| Pool error read, 24 maps | 332 | 0.29 |
| State after parsed-book eviction, prepared EPUB | 505 | 3.18 |
| List 250 recordings with 5,000 remote tracks | 294 | 18.7 |
| Ebook list, 2,000 added works | 104.8 | 9.1 |
| Discover, 2,000 added works | 102.6 | 20.8 |

The scheduler and status readers select the relevant rows. Each finished map in this fixture held 12,000 intervals. The summary for the Reading sync screen was 274 bytes against 1,172,007 for the listing with intervals. Activity and persisted errors above are distinct components of the route.

An 80-chapter EPUB with 12,000 sentences produced a 1,154,181-byte map. Revalidation with a version from the client returned 80 bytes in 4.6 ms warm. A legacy client received the full map in 28 ms. Unknown versions and changed inputs still require validation. Two simultaneous cold reads shared a single cut. Cold worker startup and copying vary with load. The main win for concurrent callers is that EPUB processing runs off the request thread. A warm state read took 2.1 ms, up from 0.69 ms, as it checks the prepared record.

Statement preparations for the recording list went from 5,547 to 19. The library response cache tracks unrelated settings and session writes separately on the server connection. In a paired trial a read after an unrelated settings write fell from 72.4 to 5.4 ms. User preferences, progress, other database connections and file checks still invalidate stale results.

## Playback and startup

The dock uses the reader's edition choice. After two seconds of stable playback, an available matching map may warm one part up to 120,000 bytes. A file transition can use a four-second source check, with fresh preference, fault and download checks. There is no speculative audio fetch. Search initially renders up to 60 matches with the full result count. Library, Book and Series controls subscribe separately from playback position.

The main JavaScript entry fell from 1,180,123 to about 1,111,000 bytes (368,873 to about 351,000 gzip). The gallery, settings and server activity chunks remain in the offline shell. These sizes measure the initial entry. The browser still installs all assets.

In headless Firefox with a synthetic 32 MiB copy split into 256 chunks, a warm HEAD fell from 35 to 17 ms and a 4 KiB read at the last chunk from 35 to 19 ms. A repeat under load measured 84 to 28 ms and 91 to 21 ms. The first HEAD still validates the entire copy and was slower in one run. In a clean Chromium context with the installed service worker, Settings, Gallery and Server Activity loaded from their deep links after the network was disabled. A [phone-size search](images/reader-search-more-phone.png) displayed 60, then 120 and finally all 150 synthetic matches. Changing the query reset the count shown to 60. First sound, file-boundary gaps, real search scroll behavior and memory during long reading sessions still need measurements on a physical phone.

## Alignment trials

See [worker settings and measurements](CTC_WORKER_POOL.md#compute-trials-996) and [native build and parity checks](../worker/native-viterbi/README.md). The single-track path reuses its finished file. Compiled code caching, pool reuse, cross-job reuse, packed consensus and the native kernel are opt-in.

On lisa, one synthetic 3,000-frame window took 492 ms warm in NumPy, 58 ms in Numba and 51 ms in Rust. Numba's uncached first call took 2,409 ms. Rust took 53 ms on its first call and its trace used 1,716,000 bytes against 6,858,000. The N150 showed no consistent warm advantage over Numba. An integrated trial mapped two jobs with equal intervals and reused both audio tracks on the second job. Measure full-job memory, latency under load, repeat encodes and agreement on labelled books before changing defaults.

Cohere Transcribe 2 Nano was tested separately on a public 11.04-second demo with its matching transcript, four CPU threads and three timed passes after warm-up. It timed all 21 words at 6.8× real time on the N150 and 5.5× on lisa, excluding model loading and audio decoding. This tests alignment of a short matching clip. It does not establish long-book timing quality, rejection of mismatched text or GPU throughput. WSL was unreachable during the trials. The current book engines remain in place.

[The Nano follow-up](NANO.md) covers the longer labelled sample, GPU and CPU measurements, automatic CPU fallback and the unrelated-text failure.
