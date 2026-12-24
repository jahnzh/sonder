// Listen on the Book page and on a series' book: the book plays and Now playing opens on its Listen face (#593).
import { useEffect, useState } from "react";
import { useAddress } from "./navigation";
import { useTransport } from "./player";
import type { Book } from "./types";

/**
 * Now playing opens as soon as the player has taken the book, not when its sound has begun: `play` answers only then,
 * and with a slow server that was seconds in which the press on Listen showed nothing (#839). It does not open before
 * the player has the book, since Now playing on an empty player makes the book ready itself, without playing it.
 */
export function useOpenListen(): (book: Book) => void {
  const { navigate } = useAddress();
  const p = useTransport();
  // `ended`: the player answered without taking the book (its device copy is incomplete, say); Now playing opens all the
  // same and shows the player's error, which is about the recording last asked for.
  const [opening, setOpening] = useState<{ book: Book; ended: boolean } | null>(null);
  const taken = !!opening && (opening.ended || p.book?.recordingId === opening.book.recordingId);
  useEffect(() => {
    if (!opening || !taken) return;
    setOpening(null);
    navigate({ name: "listen", workId: opening.book.workId });
  }, [opening, taken]);
  return (book) => {
    if (p.book?.recordingId === book.recordingId) {
      // A book asked for before this one no longer opens Now playing.
      setOpening(null);
      p.resume();
      navigate({ name: "listen", workId: book.workId });
      return;
    }
    const request = { book, ended: false };
    setOpening(request);
    void p.play(book).finally(() => setOpening((now) => (now === request ? { book, ended: true } : now)));
  };
}
