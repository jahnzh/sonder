# The server owns Guide entry identity and deterministic guards

**Retired in #1054.** Reader lookup now searches the open book for earlier mentions.

Extraction never creates Guide entry identifiers. For each 500-word chunk, the server supplies the known prefix Guide entries whose canonical names or approved aliases occur in that chunk's text. The model either reuses a supplied identifier or proposes a new entry; the server validates every reference, rejects unknown ones and assigns a stable identifier to each new entry. Earlier milestone snapshots are never rewritten when later chunks add information (ADR 0008).

Three deterministic server-side guards run on every chunk (validated in Phase 1 E6 across fiction, non-fiction and technical textbooks):
- **Parenthesized-acronym linking:** Strip trailing `(ACR)` / `(ACRs)` suffixes from proposed surfaces when the full phrase appears literally in the chunk, and link `Full Name (ACR)` definitions to a single Guide entry (eliminating textbook duplicates such as `Version Control Systems` / `VCSs` and `Subversion` / `SVN`).
- **Generic single-word alias guard:** Bare generic nouns and adjectives (`Museum`, `Library`, `Persian`, `King`, `System`, `Commit`, singulars of plural group names, and qualifier-conflicting names such as `India Museum` vs. `Museum of Alexandria`) are never promoted to global literal match strings; they are recorded as local mentions only.
- **Kind-safe resolution:** `place`, `person` and `group` entries are never merged into each other (preventing false merges such as `Macedonia` the place and `Macedonians` the people).

## Considered options

- **Model-created identifiers with a window of recent entities** (first #378 prototype). Rejected: produced 239 names with duplicate identifiers in *A Game of Thrones*.
- **Versioned story-revelation identity links and post-hoc graph splits** (#378). Superseded on 2026-12-01: with the relationship graph retired in favor of the leaner Guide, server-owned prefix matching plus the three deterministic guards above keep duplicate and false-merge rates near zero without a versioned graph-merge engine.
- **Unattended Jev `choice` auto-linking for runtime fuzzy selections** (Phase 1 E5). Rejected: even at 0.99 confidence, thematically related phrases false-matched (`"hello world"` → `"repository"`, `"S.P.Q.R."` → `"Rome"`). Runtime fuzzy matches are surfaced only as 1-tap *"Did you mean…?"* suggestion chips.

## Consequences

- Extraction requests carry a registry of known prefix Guide entries retrieved by name/alias, not by recency, and strictly limited to entries established before that chunk.
- Later chunks may append new milestone snapshots and aliases to an existing Guide entry, each tagged with its chunk end ordinal, so views at earlier cutoffs remain unchanged.
- Measurements: issue #378 (Nov 2026) and Phase 1 E2/E5/E6 reports (`artifacts/reading-assist-phase1/`).
