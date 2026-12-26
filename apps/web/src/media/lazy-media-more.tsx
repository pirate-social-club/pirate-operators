import { createSignal, lazy, Show } from "solid-js";
import { IconDotsThree } from "../design-system.ts";
import { loadOnce } from "../live/load-once.ts";
import { DeferredFeatureBoundary } from "../ui/deferred-feature-boundary.tsx";

export interface MediaMoreAction {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void;
}

const MORE_LABEL = "More options";
const PHONE_TOP = "calc(env(safe-area-inset-top, 0px) + 4px)";
/** Clears the host's 4rem mobile header. */
const PHONE_TOP_BELOW_HEADER = "calc(env(safe-area-inset-top, 0px) + 4rem + 4px)";

const loadMediaMoreMenu = loadOnce(() => import("./media-more-menu.tsx"));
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
  readonly isMuted: boolean;
  readonly onToggleMute: () => void;
  readonly actions?: readonly MediaMoreAction[];
  readonly belowHeader?: boolean;
}) {
  const [menuOpen, setMenuOpen] = createSignal(false, { ownedWrite: true });
  const [desktopLoaded, setDesktopLoaded] = createSignal(false, {
    ownedWrite: true,
  });
  const [sheetOpen, setSheetOpen] = createSignal(false, { ownedWrite: true });
  const [sheetLoaded, setSheetLoaded] = createSignal(false, {
    ownedWrite: true,
  });
  let phoneTrigger: HTMLButtonElement | undefined;

  const openDesktop = () => {
    setMenuOpen(true);
    setDesktopLoaded(true);
  };

  const desktopButton = () => (
    <button
      type="button"
      aria-label={MORE_LABEL}
      aria-haspopup="menu"
      aria-expanded={menuOpen() ? "true" : "false"}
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
      <IconDotsThree class="size-7" />
    </button>
  );

  return (
    <>
      {/* Desktop: 52px translucent circle inside the card, menu below it */}
      <div
        class="absolute right-3 top-3 z-40 max-md:hidden"
        data-media-more="desktop"
      >
        <Show when={desktopLoaded()} fallback={desktopButton()}>
          <DeferredFeatureBoundary
            feature="Video options"
            loadingFallback={desktopButton()}
            exitLabel="Close"
            onExit={() => {
              setMenuOpen(false);
              setDesktopLoaded(false);
            }}
            class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
          >
            <LazyMediaMoreDesktop
              open={menuOpen()}
              onOpenChange={setMenuOpen}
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
          aria-expanded={sheetOpen() ? "true" : "false"}
          class="flex size-14 cursor-pointer items-center justify-center rounded-full text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.stopPropagation();
            setSheetOpen(true);
            setSheetLoaded(true);
          }}
        >
          <IconDotsThree class="size-8" />
        </button>
      </div>
      <Show when={sheetOpen() || sheetLoaded()}>
        <DeferredFeatureBoundary
          feature="Video options"
          loadingFallback={null}
          exitLabel="Close"
          onExit={() => {
            setSheetOpen(false);
            setSheetLoaded(false);
            phoneTrigger?.focus({ preventScroll: true });
          }}
          class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
        >
          <LazyMediaMoreSheet
            open={sheetOpen()}
            onOpenChange={setSheetOpen}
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
