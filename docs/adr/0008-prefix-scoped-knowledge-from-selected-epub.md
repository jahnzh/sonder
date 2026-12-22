# Generate a shared Guide in single-pass prefix chunks of the selected EPUB

**Retired in #1054.** Reader lookup now searches the open book for earlier mentions.

A work's Guide is tied to the EPUB edition it was prepared from, with generated entries shared across all users of the server and cached offline under Keep on this device; choosing another edition requires preparing its Guide so citations and cutoffs stay meaningful. Pre-processing walks the edition's prepared text forward in **500-word sub-chapter chunks** using a **single-pass fast generative LLM**, exposing each step only to the current chunk and prior snapshots, and storing progressive milestone snapshots rather than generating full-book biographies and stripping spoilers afterward.

Pre-processing is explicitly started per book by the administrator (never auto-run on import), reports progress through Activity › Server, and makes completed chapters usable while later chapters are still being prepared. Optional live-AI lookups (off by default until admin-enabled with a spend cap) use strict closed-world prefix prompting and cache answers per `(edition, query, cutoff)` across users.

## Considered options

- **Assertion graph and multi-stage extraction (#378).** Superseded on 2026-12-01: the assertion-and-relationship-graph model added heavy complexity and deduplication noise without helping the core lookup-while-reading flow.
- **Local heuristics / NER + System 1 (TypeSafe Jev) filtering for discovery (Phase 1 E1).** Rejected: missed lowercase non-fiction and textbook concepts (27–60% recall) and proper nouns (45–64%) compared to cheap single-pass LLM discovery (100% proper-noun recall, 53–100% lowercase recall).
- **3-stage Jev-gated pre-processing (detector LLM + Jev update gate + writer LLM, Phase 1 E2).** Rejected for bulk pre-processing: at a 0.65 update gate, Jev skipped 14–31% of mentions and 0% of 1,000-word chunks avoided a writer call, making Jev + Haiku 1.2–1.5× costlier than single-pass Haiku and Jev + Sonnet 3.8–4.5× costlier. Single-pass `gemini-4-hydrogen-low` at 500-word chunks delivered cleaner cards at ~$0.12/100k words and 14.5 s/chunk (Phase 1 E6).
- **1,000-word or chapter-level chunks (Phase 1 E3).** Rejected: 500-word chunks halved mid-chapter same-chunk reveal exposure (6/12 vs. 10/12) and kept mean lag to ~305 words.

## Consequences

- TypeSafe Jev (`jev-1.14.0`, optional in Settings › Connections) is reserved for narrow System 1 decisions where it clearly wins: runtime fuzzy-selection *"Did you mean…?"* suggestion chips (~171 ms p50, never silent auto-redirect because related phrases can false-match even at 0.99 confidence, Phase 1 E5), live-cache freshness checks (~184 ms p50, 83% P/R), and salience scoring for `Smart` term highlights.
- Writer prompts forbid editorial meta-references (*"in this passage"*, *"the excerpt"*) and ambiguous *"last"* / *"final"* wording for recency; UI labels use **"First introduced"** and **"Most recent before here"**.
- Pretrained model knowledge remains a separate risk mitigated—not proven zero—by closed-world unpublished-manuscript prompting (0/48 target leaks in Phase 1 E3 Prompt B/B2).
