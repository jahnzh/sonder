// A tap on the Android app's media notification opens Now playing on the book that plays.
import { useEffect, useState } from "react";
import { isAndroidUpdateApp } from "./native-app-update";
import { useAddress } from "./navigation";
import { useOpenListen } from "./open-listen";
import { usePlayer } from "./player";
import type { Book } from "./types";

/** What the service holds at the tap (`SonderAudioPlugin.handleOnNewIntent`). */
export type PlayingTap = { recordingId: string; playing: boolean };
type TapPlugin = {
  addListener(event: "openPlaying", listener: (tap: PlayingTap) => void): Promise<{ remove: () => Promise<void> }>;
};

/**
 * What a tap opens; null while the book is not read yet, or when this account does not have it. The player's own book
 * comes first. A page that holds no book (the app was swiped away while the service played on) starts the book that
 * plays again from the place the service kept: only showing it would load it paused and stop the sound.
 */
export function openedByTap(tap: PlayingTap, held: Pick<Book, "workId"> | null, books: readonly Book[]): { workId: string } | { play: Book } | null {
  if (held) return { workId: held.workId };
  const book = books.find((entry) => entry.recordingId === tap.recordingId && entry.tracks.length > 0);
  if (!book) return null;
  return tap.playing ? { play: book } : { workId: book.workId };
}

/** In the app inside the player: listens for the tap. */
export function OpenPlaying({ books }: { books: readonly Book[] }) {
  const { navigate, route } = useAddress();
  const player = usePlayer();
  const openListen = useOpenListen();
  const [tap, setTap] = useState<PlayingTap | null>(null);
  useEffect(() => {
    if (!isAndroidUpdateApp()) return;
    let live = true;
    let handle: Promise<{ remove: () => Promise<void> }> | null = null;
    void import("@capacitor/core")
      .then(({ registerPlugin }) => {
        // The tap that opened the app is held by the plugin until something listens.
        if (live) return (handle = registerPlugin<TapPlugin>("SonderAudio").addListener("openPlaying", (event) => { if (live) setTap(event); }));
      })
      .catch((error) => console.warn("open-playing: the notification's tap is not heard", error));
    return () => {
      live = false;
      void handle?.then((listener) => listener.remove()).catch(() => {});
    };
  }, []);
  const opened = tap ? openedByTap(tap, player.book, books) : null;
  useEffect(() => {
    if (!opened) return;
    setTap(null);
    if ("play" in opened) return openListen(opened.play);
    // Reading along with the book that plays is already at it.
    if (route.name === "read" && route.workId === opened.workId) return;
    navigate({ name: "listen", workId: opened.workId });
  }, [opened]);
  return null;
}
