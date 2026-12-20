# Sparse whole-book sync with a reversible rollout

Whole-book sync can sample distributed audio and locate timed speech in the
ebook instead of encoding the entire recording. This makes new English,
German and Mandarin jobs practical on the existing GPU and CPU pool. The
server opts each new generation in with a flag, and each worker has a separate
flag and locally provisioned models. The worker returns the existing reader
interval format. The server keeps a better published map when a new result is
empty or has materially lower coverage.

Use the existing whole-book engine identity for compatibility with deployed
clients and keep dense and sparse maps in the same generation. A new generation
would trigger automatic rebuilds of good maps merely because the algorithm
changed. `sparseResult` identifies the backend actually used; an English job
can fall back to dense if optional capabilities are missing. This narrows ADR
0016's rule that every aligner change creates a generation and rebuilds every
map. It does not change existing map IDs or invalidate dense caches.

Sparse matching keeps a chain of increasing, uniquely supported text anchors,
interpolates only within locally supported bounds, and leaves uncertain spans
unsynced. Word timing and a speech-weighted clock improve placement; pinyin
can recover Mandarin matches. This is an estimated map, not a proof that
editions match. Recognition uses six-second clips, adapting the sampling
spacing and retrying uncertain clips. Quality and end-to-end latency must be
measured on full books against independent timing references before rollout.
The dense English path and the window endpoints remain available for rollback.
Sparse jobs repeat their work after a worker restart; dense track emissions and
finished groups remain reusable by dense jobs as before.
