# An explicit knowledge cutoff for the Guide

**Retired in #1054.** Reader lookup now searches the open book for earlier mentions.

The Guide (`#book/<workId>/guide`) and inline Lookup cards default to spoiler-free mode using a knowledge cutoff explicitly chosen by the user, rather than automatically granting access through the furthest position ever reached. Suggest the narrated sentence while following audio, otherwise the reading position; show the cutoff and require a manual choice when no reliable position is available, so rewinding or uncertain alignment does not silently reveal later material.

Moving the cutoff backward restricts available entries, aliases and milestone snapshots again, and complete-mode context must never enter spoiler-free live-AI answers. This sacrifices automatic reuse of unrestricted context in favor of a consistent user-controlled spoiler limit; filtering supplied context cannot guarantee that a pretrained model never reveals outside knowledge.

The cutoff stays fixed while a Lookup card or the Guide is open, while narration keeps playing; an explicit "Update to my position" action adopts a new position. Lookup cards serve only milestone snapshots from completed chunks whose end ordinal is at or before the cutoff, and passage jump links move the reader only without seeking audio.

*Updated 2026-12-01: narrowed from #378's chat, glossary and relationship graph to the Guide and Lookup card.*
