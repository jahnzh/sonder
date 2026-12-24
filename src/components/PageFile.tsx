// A page of the app that is a file of its own (src/own-file.ts). While the file is asked for the page is empty, as
// before; when it cannot be loaded the page says so and offers Try again, and the rest of the app (the player, the tab
// bar, playback) goes on (#908). When the file is gone after an update of the server only a reload brings it: the page
// then offers the same reload as the update notice, which pauses first and keeps the place. The app never reloads by
// itself, since that would stop the audio.
import { useEffect, useState, type ComponentType } from "react";
import { claimUpdateNotice, reloadForUpdate } from "../app-update";
import { FileNotLoaded, type FileFailure, type OwnFile } from "../own-file";
import { usePlayer } from "../player";
import { Button } from "../parts/Button";
import { Group } from "../parts/Group";
import { PageHeader } from "../parts/PageHeader";
import { Row } from "../parts/Row";

export const NOT_LOADED = "This page could not be loaded";
export const UPDATED = "The app has been updated since you opened it.";
export const PAGE_ERROR = "The app has an error on this page.";

function Reload() {
  // The parts gallery has no player.
  const player = usePlayer() as ReturnType<typeof usePlayer> | null;
  const [reloading, setReloading] = useState(false);
  // One Reload on screen: the shell's update notice stays away while this one shows (#733).
  useEffect(() => claimUpdateNotice(), []);
  return (
    <Button
      disabled={reloading}
      onClick={() => {
        setReloading(true);
        void reloadForUpdate(() => {
          if (player?.playing) player.toggle();
        }).catch(() => setReloading(false));
      }}
    >
      {reloading ? "Reloading…" : "Reload"}
    </Button>
  );
}

/**
 * The page `pick` takes from the file `load` brings. `title` is the page's Title while the page itself, which draws it,
 * could not be loaded; null where the Title is on screen already.
 */
export function pageFile<Module, Props extends object>(
  load: OwnFile<Module>,
  pick: (module: Module) => ComponentType<Props>,
  title: (props: Props) => string | null,
): ComponentType<Props> {
  let Loaded: ComponentType<Props> | null = null;
  return function PageFile(props: Props) {
    const [failure, setFailure] = useState<FileFailure | "error" | null>(null);
    const [asking, setAsking] = useState(true);
    useEffect(() => {
      if (!asking) return;
      let shown = true;
      load().then(
        (module) => {
          Loaded = pick(module);
          if (shown) setAsking(false);
        },
        (error: unknown) => {
          if (!shown) return;
          // An error of the page's own code is reported like any other; asking again would not help.
          if (error instanceof FileNotLoaded) console.error(error);
          else reportError(error);
          setFailure(error instanceof FileNotLoaded ? error.failure : "error");
          setAsking(false);
        },
      );
      return () => {
        shown = false;
      };
    }, [asking]);
    // On a slow line the file may come while the message is on screen: the page then shows by itself.
    useEffect(() => {
      if (!failure || asking) return;
      let shown = true;
      void load.arrival.then(() => {
        if (shown) setAsking(true);
      });
      return () => {
        shown = false;
      };
    }, [failure, asking]);
    if (Loaded) return <Loaded {...props} />;
    if (!failure) return null;
    const heading = title(props);
    return (
      <div style={{ display: "grid", gap: "var(--space-24)" }}>
        {heading && <PageHeader title={heading} />}
        <div role="alert">
          <Group label={NOT_LOADED}>
            <Row
              label={NOT_LOADED}
              detail={failure === "gone" ? UPDATED : failure === "error" ? PAGE_ERROR : undefined}
              control={failure === "error" ? undefined : failure === "gone" ? <Reload /> : (
                <Button disabled={asking} aria-busy={asking || undefined} onClick={() => setAsking(true)}>
                  Try again
                </Button>
              )}
            />
          </Group>
        </div>
      </div>
    );
  };
}
