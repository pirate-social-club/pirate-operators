import { createEffect, createSignal, lazy, Show } from "solid-js";
import { IconDotsThree, Spinner } from "../design-system.ts";
import { loadOnce } from "../live/load-once.ts";
import {
  createDelayedLoading,
  DeferredFeatureBoundary,
  restoreFocus,
} from "../ui/deferred-feature-boundary.tsx";
import type { VideoClipSummary } from "./video-moderation.tsx";

export interface MediaMoreAction {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void;
}

const MORE_LABEL = "More options";
const PHONE_TOP = "calc(env(safe-area-inset-top, 0px) + 4px)";
/** Clears the host's 4rem mobile header. */
const PHONE_TOP_BELOW_HEADER = "calc(env(safe-area-inset-top, 0px) + 4rem + 4px)";

let mediaMoreResolved = false;
const loadMediaMoreMenu = loadOnce(() =>
  import("./media-more-menu.tsx").then((mod) => {
    mediaMoreResolved = true;
    return mod;
  }),
);
const LazyMediaMoreDesktop = lazy(loadMediaMoreMenu, {
  export: "MediaMoreDesktop",
});
const LazyMediaMoreSheet = lazy(loadMediaMoreMenu, {
  export: "MediaMoreSheet",
});

/**
 * Lightweight video More triggers that load Kobalte DropdownMenu and Sheet
 * only when a viewer first opens video options.
 */
export function LazyMediaMore(props: {
  /** False when another video row is active so a slow load never opens over it. */
  readonly active?: boolean;
  /** Identifies this clip (song, author, timestamp) inside the menu/sheet. */
  readonly clip?: VideoClipSummary;
  readonly isMuted: boolean;
  readonly onToggleMute: () => void;
  readonly actions?: readonly MediaMoreAction[];
  readonly belowHeader?: boolean;
}) {
  const [menuOpen, setMenuOpen] = createSignal(false, { ownedWrite: true });
  const [desktopLoaded, setDesktopLoaded] = createSignal(false, {
    ownedWrite: true,
  });
  const [desktopError, setDesktopError] = createSignal(false, {
    ownedWrite: true,
  });
  const [sheetOpen, setSheetOpen] = createSignal(false, { ownedWrite: true });
  const [sheetLoaded, setSheetLoaded] = createSignal(false, {
    ownedWrite: true,
  });
  const [sheetError, setSheetError] = createSignal(false, {
    ownedWrite: true,
  });
  const isActive = () => props.active !== false;
  const desktopBusy = createDelayedLoading(
    () => isActive() && menuOpen() && !desktopLoaded() && !desktopError(),
  );
  const phoneBusy = createDelayedLoading(
    () => isActive() && sheetOpen() && !sheetLoaded() && !sheetError(),
  );
  let desktopTrigger: HTMLButtonElement | undefined;
  let phoneTrigger: HTMLButtonElement | undefined;

  createEffect(isActive, (active) => {
    if (active) return;
    setMenuOpen(false);
    setSheetOpen(false);
    setDesktopError(false);
    setSheetError(false);
  });

  createEffect(
    () => isActive() && menuOpen(),
    (open) => {
      if (!open) {
        setDesktopError(false);
        return;
      }
      if (desktopLoaded()) return;
      let alive = true;
      void loadMediaMoreMenu().then(
        () => {
          if (alive) setDesktopLoaded(true);
        },
        () => undefined,
      );
      return () => {
        alive = false;
      };
    },
  );

  createEffect(
    () => isActive() && sheetOpen(),
    (open) => {
      if (!open) {
        setSheetError(false);
        return;
      }
      if (sheetLoaded()) return;
      let alive = true;
      void loadMediaMoreMenu().then(
        () => {
          if (alive) setSheetLoaded(true);
        },
        () => undefined,
      );
      return () => {
        alive = false;
      };
    },
  );

  const openDesktop = () => {
    if (!isActive()) return;
    setDesktopError(false);
    setMenuOpen(true);
    if (mediaMoreResolved) setDesktopLoaded(true);
  };

  const openPhone = () => {
    if (!isActive()) return;
    setSheetError(false);
    setSheetOpen(true);
    if (mediaMoreResolved) setSheetLoaded(true);
  };

  return (
    <>
      {/* Desktop: 52px translucent circle inside the card, menu below it */}
      <div
        class="absolute right-3 top-3 z-40 max-md:hidden"
        data-media-more="desktop"
      >
        <Show when={!desktopLoaded()}>
          <button
            ref={(el) => {
              desktopTrigger = el;
            }}
            type="button"
            aria-label={MORE_LABEL}
            aria-haspopup="menu"
            aria-expanded={isActive() && menuOpen() ? "true" : "false"}
            aria-busy={desktopBusy() ? "true" : undefined}
            class="flex size-[52px] cursor-pointer items-center justify-center rounded-full bg-black/30 text-foreground transition-colors hover:bg-black/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={(event) => {
              event.stopPropagation();
              openDesktop();
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              event.stopPropagation();
              openDesktop();
            }}
          >
            <Show when={desktopBusy()} fallback={<IconDotsThree class="size-7" />}>
              <Spinner size="sm" />
            </Show>
          </button>
        </Show>
        <Show when={(isActive() && menuOpen()) || desktopLoaded()}>
          <DeferredFeatureBoundary
            feature="Video options"
            loadingFallback={null}
            exitLabel="Close"
            onError={() =>
              queueMicrotask(() => {
                setDesktopLoaded(false);
                setDesktopError(true);
              })
            }
            onExit={() => {
              setMenuOpen(false);
              setDesktopLoaded(false);
              setDesktopError(false);
              restoreFocus(desktopTrigger);
            }}
            class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
          >
            <LazyMediaMoreDesktop
              open={isActive() && menuOpen()}
              onOpenChange={setMenuOpen}
              clip={props.clip}
              isMuted={props.isMuted}
              onToggleMute={props.onToggleMute}
              actions={props.actions}
            />
          </DeferredFeatureBoundary>
        </Show>
      </div>

      {/* Phone: 56px unfilled hit area at the top right, rows in a sheet */}
      <div
        class="absolute right-1 z-40 md:hidden"
        style={{ top: props.belowHeader ? PHONE_TOP_BELOW_HEADER : PHONE_TOP }}
        data-media-more="phone"
      >
        <button
          ref={(el) => {
            phoneTrigger = el;
          }}
          type="button"
          aria-label={MORE_LABEL}
          aria-haspopup="dialog"
          aria-expanded={isActive() && sheetOpen() ? "true" : "false"}
          aria-busy={phoneBusy() ? "true" : undefined}
          class="flex size-14 cursor-pointer items-center justify-center rounded-full text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.stopPropagation();
            openPhone();
          }}
        >
          <Show when={phoneBusy()} fallback={<IconDotsThree class="size-8" />}>
            <Spinner size="sm" />
          </Show>
        </button>
      </div>
      <Show when={(isActive() && sheetOpen()) || sheetLoaded()}>
        <DeferredFeatureBoundary
          feature="Video options"
          loadingFallback={null}
          exitLabel="Close"
          onError={() =>
            queueMicrotask(() => {
              setSheetLoaded(false);
              setSheetError(true);
            })
          }
          onExit={() => {
            setSheetOpen(false);
            setSheetLoaded(false);
            setSheetError(false);
            restoreFocus(phoneTrigger);
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazyMediaMoreSheet
            open={isActive() && sheetOpen()}
            onOpenChange={setSheetOpen}
            clip={props.clip}
            returnFocus={() =>
              phoneTrigger?.isConnected ? phoneTrigger : undefined
            }
            isMuted={props.isMuted}
            onToggleMute={props.onToggleMute}
            actions={props.actions}
          />
        </DeferredFeatureBoundary>
      </Show>
    </>
  );
}
