# Nothing is drawn over the book's text

The reader's bars, sheets and notes used to lie over the text and come and go, so a tap for the controls hid the lines being read. The reader's page is now three bands that keep their height whether the controls show or not: a head (44), the text, and a foot (72), plus the safe areas of a phone. Everything the reader shows besides the book goes into the head or the foot, or is a page of its own. The owner asked for exactly this rule on 2026-11-16; the cost, accepted, is 116 px of a phone's height that the text never gets.

- **Controls** appear in the head and the foot on a tap on the text and stay until the next tap. No timer hides them, because they cover nothing. At rest the foot keeps the progress line, the time left and Pause. *Amended on 2026-12-01 (below): the tap is on the head or the foot, no longer on the text.*
- **Something used while reading and that changes the layout** (Appearance, with the reading mode as its first row) docks under the text, and the text is laid out again in what is left, keeping the narrated sentence in view.
- **Something used for a moment** (speed, the sleep timer) takes the place of the foot's transport row, with Done to go back. The text is neither covered nor laid out again. *Superseded on 2026-11-24 by the amendment "a setting's pop-up" (#890), below.*
- **Something that leads elsewhere** (Chapters, Bookmarks, Search) is a page.
- **Every message while reading** appears in the foot: Undo after Listen from here, an error, another session saved a different place, an update is ready, a confirmation. No toast, dialog or sheet opens over the text.

The rule is about the book's text. Elsewhere in the app tooltips, sheets and dialogs open over rows as usual.

## Considered options

- **Bars over the text that hide after a few seconds** (the reader before this). Refused: the text under them is unreadable while they show, and the page jumps if they push it instead.

## Consequences

- The epub.js view is sized once to the text band and not again on a tap.
- A browser test asserts the rule itself: in every state the boxes of the head, the foot and any docked panel do not intersect the box of the text.

## Amendment, 2026-11-23: the text position rail (#804)

The new reading view (ADR 0025) has a text position rail: the book's chapters as a thin column, a thumb for the place in view and a narration mark for the narrated sentence's place. It stands in the text band's right margin over the band's whole height, and unlike the controls it is always there, shown or not.

- **The rule is about what is drawn.** Every box the rail draws, with its ring or halo, lies in the band's right margin and over no line of the book. The box a finger can take around the thumb (44 by 44) reaches over the line ends beside it; it draws nothing, and on touch it takes only a drag up or down: a tap there is the text's tap.
- **The margin rule.** The text's right margin in the new view is never narrower than the rail's column, 24 px, whatever Appearance's Margin is; the left margin stays as set. The rail is in place from the moment the book opens, so showing it lays nothing out again. The band shows no scrollbar of the browser's, which would show the place among the loaded parts rather than in the book.
- The browser test of the rule includes the rail: at rest, away from the narration, held and zoomed, its drawn boxes lie inside the text band and intersect no box of the text. In pages mode (#803) the same holds: the right margin of the page at the band's right edge is the rail's column, and the test runs in both modes.

## Amendment, 2026-11-24: a setting's pop-up, and the notice that leaves the controls in place (#890)

In use the bullet "something used for a moment" cost too much: one tap on Speed took every other control away until Done, and a notice with Undo did the same for 8 seconds. The owner asked for a pop-up above the button and for the Undo not to block the rest of the controls.

> **Amendment: a setting's pop-up.** Speed and the sleep timer open as a pop-up above their button in the foot; the transport row stays. It is the one thing drawn over the book's text, and only so: the reader's tap on its button opens it and nothing else does; it reaches at most 120 px into the text band; the page is not dimmed and the text is not laid out again; a tap outside it, Escape, its button again or the controls hiding closes it. No message appears this way.

- **The notice with Undo stays in the foot, in the status line's place.** "Listening from here" and "Bookmark removed" no longer take the transport row: on a phone with the controls shown the notice takes the foot's first row for its 8 seconds, the timeline's (the scrubber and its times) or, for a book without a recording, the status line's (the chapter and "N% of the book"), and at rest the lower row where the place and the time left stand, with Undo directly after the sentence. The skip buttons, Play or Pause, the sleep timer and Speed stay, or without a recording Chapters and the position slider. Undo's target is 44 high and reaches over the text band's last line, drawing nothing there, as the rail's grip does. So the rule's "every message while reading appears in the foot" still holds. The foot's other messages keep the row's place.
- A tap on the text while a setting pop-up is open only closes it: a layer over the text band that draws nothing takes that tap, so it does not also show or hide the controls, turn a page, follow a link or start Listen from here.
- The browser test of the rule allows the setting pop-up and nothing else: with one open, every element whose box meets the text band, other than the band's own content and the elements it stands in, is either that pop-up, standing on the band's lower edge and reaching at most 120 px into it with its shadow, or the layer that draws nothing; with none open the test is as strict as before.

## Amendment, 2026-12-01: Lookup card docking and revamped reader controls

Adding inline Guide lookups made tapping the center of the text for controls collide with double-tap *Listen from here*, while long-pressing a word matches standard e-reader muscle memory for lookups. Because the Head (44 px) and Foot (72 px) are already always visible at rest under this record, toggling controls no longer needs to live on the book's text.

- **Docked Lookup card.** On a phone, opening a Lookup card docks it below the text band in the foot's place (like Appearance), growing to fit its entry up to 480 px and scrolling internally beyond that; the text band lays out again above it with the looked-up word kept in view. Mode and Knowledge cutoff edit in place inside the card with Done. On a desktop, Lookup cards and the Guide share one docked side panel beside the text band (narrowing a two-page spread to one page). Drag-selecting a multi-word phrase puts **Look up** in the Foot, never in a floating bubble over prose.
- **Revamped reader touch controls (Model C + A hybrid with narrow edge zones):**
  - **Tap Head or Foot** (outside active buttons such as Pause or Back): shows or hides the reader's full controls in the Head and Foot. Tapping plain text never opens controls; when controls are already shown on a phone (with no setting pop-up or docked Appearance open), a plain single tap in the text (once no second tap arrives for *Listen from here*), a page turn, or a hand scroll hides them (#947).
  - **Pages mode navigation:** swipe left/right anywhere, or tap the narrow outer ~15% left/right edge zones (zero-delay instant page turn; desktop keeps side arrows and `←`/`→`).
  - **Tap a Term highlight:** opens its docked Lookup card immediately (takes priority over an edge tap if a highlighted term falls near a margin).
  - **Long-press any word** (or drag-select a phrase): opens the Lookup card for that word (or reveals **Look up** in the Foot for a phrase).
  - **Double-tap any sentence** (middle ~70% in Pages mode, anywhere in Scroll mode): **Listen from here**, with the existing Undo notice in the Foot.
- **Browser test:** The "nothing over the book's text" invariant holds unchanged when a Lookup card is docked (its box sits below the text band on mobile or beside it on desktop, intersecting no text).

## Amendment, 2026-12-13. Routine messages and listening presets (#890)

With the controls visible, the timeline or status line holds Undo, “Finding the place in the text…” and “An update is ready” on both phone and desktop. The listener can still pause, skip and adjust playback while reading those messages. Errors and position conflicts keep the transport row because the listener must resolve them before continuing.

The speed and sleep pop-ups have two rows of 44 px controls. The 112 px panel and its shadow stay within the 120 px limit. A timer choice closes the pop-up. Speed stays open so a preset can be fine-tuned.
