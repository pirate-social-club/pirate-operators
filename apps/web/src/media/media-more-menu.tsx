import { createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconDotsThree,
  Sheet,
  SheetContent,
  SheetTitle,
} from "../design-system.ts";
import type { MediaMoreAction } from "./lazy-media-more.tsx";
import type { VideoClipSummary } from "./video-moderation.tsx";

const MORE_LABEL = "More options";

interface MoreRow {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void;
}

const rowsOf = (
  isMuted: boolean,
  onToggleMute: () => void,
  actions?: readonly MediaMoreAction[],
): readonly MoreRow[] => [
  {
    id: "mute",
    label: isMuted ? "Unmute" : "Mute",
    onSelect: onToggleMute,
  },
  ...(actions ?? []),
];

const runAfterClose = (action: (() => void) | undefined) => {
  if (action) setTimeout(action, 0);
};

/** Flips true one microtask after initial DOM settle so Popper measures the
 * live trigger and the opening click completes before dismiss listeners attach. */
function useMountedAfterSettled(beforeOpen?: () => void) {
  const [mounted, setMounted] = createSignal(false, { ownedWrite: true });
  let alive = true;
  onCleanup(() => {
    alive = false;
  });
  onSettled(() => {
    if (!mounted())
      queueMicrotask(() => {
        if (!alive) return;
        beforeOpen?.();
        setMounted(true);
      });
  });
  return mounted;
}

export function MediaMoreDesktop(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly clip?: VideoClipSummary;
  readonly isMuted: boolean;
  readonly onToggleMute: () => void;
  readonly actions?: readonly MediaMoreAction[];
}) {
  let triggerEl: HTMLButtonElement | undefined;
  let focusTriggerOnClose = false;
  // Focus the real trigger right before Kobalte opens so Escape and menu
  // actions restore focus to the More button rather than document.body.
  const mounted = useMountedAfterSettled(() => {
    if (props.open && triggerEl?.isConnected) {
      triggerEl.focus({ preventScroll: true });
    }
  });
  let pendingMenuAction: (() => void) | undefined;

  return (
    <DropdownMenu
      open={mounted() && props.open}
      placement="bottom-end"
      gutter={8}
      modal={false}
      onOpenChange={(open) => {
        props.onOpenChange(open);
        if (open) return;
        if (focusTriggerOnClose && triggerEl?.isConnected) {
          focusTriggerOnClose = false;
          queueMicrotask(() => triggerEl?.focus({ preventScroll: true }));
        }
        const action = pendingMenuAction;
        pendingMenuAction = undefined;
        runAfterClose(action);
      }}
    >
      <DropdownMenuTrigger
        ref={(el: HTMLButtonElement) => {
          triggerEl = el;
        }}
        aria-label={MORE_LABEL}
        class="flex size-[52px] cursor-pointer items-center justify-center rounded-full bg-black/30 text-foreground transition-colors hover:bg-black/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(event: MouseEvent) => event.stopPropagation()}
      >
        <IconDotsThree class="size-7" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        onEscapeKeyDown={() => {
          focusTriggerOnClose = true;
        }}
        onCloseAutoFocus={(event: Event) => {
          if (!focusTriggerOnClose || !triggerEl?.isConnected) return;
          focusTriggerOnClose = false;
          event.preventDefault();
          triggerEl.focus({ preventScroll: true });
        }}
        class="w-[220px] min-w-0 rounded-[var(--radius-lg)] border-border-soft bg-card p-1 text-foreground shadow-none outline-none"
      >
        <Show when={props.clip}>
          {(clip) => (
            <div
              class="mb-1 border-b border-border-soft px-3 py-2 text-start"
              data-media-more-clip
              dir="auto"
            >
              <p class="truncate text-sm font-medium leading-5 text-foreground">
                {clip().title}
              </p>
              <Show when={clip().detail}>
                {(detail) => (
                  <p class="truncate text-xs leading-4 text-muted-foreground">
                    {detail()}
                  </p>
                )}
              </Show>
            </div>
          )}
        </Show>
        <For each={rowsOf(props.isMuted, props.onToggleMute, props.actions)}>
          {(row) => (
            <DropdownMenuItem
              class="h-11 rounded-[var(--radius-md)] py-0 pe-3 ps-3 text-base leading-6 text-foreground"
              data-media-more-row={row.id}
              onSelect={() => {
                if (row.id === "mute") row.onSelect();
                else pendingMenuAction = row.onSelect;
              }}
            >
              {row.label}
            </DropdownMenuItem>
          )}
        </For>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MediaMoreSheet(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly clip?: VideoClipSummary;
  readonly returnFocus?: () => HTMLElement | undefined;
  readonly isMuted: boolean;
  readonly onToggleMute: () => void;
  readonly actions?: readonly MediaMoreAction[];
}) {
  const mounted = useMountedAfterSettled();
  let pendingSheetAction: (() => void) | undefined;

  return (
    <Sheet open={mounted() && props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="bottom"
        class="gap-0 border-x-0 border-b-0 border-t border-border bg-background px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] pt-3 shadow-[0_24px_80px_rgb(0_0_0_/_0.18)] md:hidden"
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus?.();
          if (target) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
          const action = pendingSheetAction;
          pendingSheetAction = undefined;
          runAfterClose(action);
        }}
      >
        <SheetTitle class="sr-only">{MORE_LABEL}</SheetTitle>
        <div class="flex h-11 justify-center" data-media-more-header>
          <div aria-hidden="true" class="h-1.5 w-12 rounded-full bg-border" />
        </div>
        <Show when={props.clip}>
          {(clip) => (
            <div
              class="border-b border-border-soft pb-3 text-start"
              data-media-more-clip
              dir="auto"
            >
              <p class="truncate text-sm font-medium leading-5 text-foreground">
                {clip().title}
              </p>
              <Show when={clip().detail}>
                {(detail) => (
                  <p class="truncate text-xs leading-4 text-muted-foreground">
                    {detail()}
                  </p>
                )}
              </Show>
            </div>
          )}
        </Show>
        <div class="flex flex-col">
          <For each={rowsOf(props.isMuted, props.onToggleMute, props.actions)}>
            {(row, index) => (
              <button
                type="button"
                class={cn(
                  "flex w-full cursor-pointer items-center text-start text-base leading-6 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  index() === 0
                    ? "h-14 pt-2"
                    : "h-12 border-t border-border-soft",
                )}
                data-media-more-row={row.id}
                onClick={() => {
                  if (row.id === "mute") {
                    row.onSelect();
                    props.onOpenChange(false);
                    return;
                  }
                  pendingSheetAction = row.onSelect;
                  props.onOpenChange(false);
                }}
              >
                {row.label}
              </button>
            )}
          </For>
        </div>
      </SheetContent>
    </Sheet>
  );
}
