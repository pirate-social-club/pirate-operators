// Independently owned source copy. src/features/posts/shared-engagement/content-overflow-menu.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Adapter differences: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
import { For, Show } from "solid-js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconDotsThree,
  Spinner,
} from "../../design-system.ts";

export interface ContentAction {
  readonly label: string;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly run: () => void;
}

/**
 * Controllers supply permitted actions; no handler means no menu.
 *
 * `inline` draws the 32px mark of a card's author row while keeping a 44px
 * touch target. The target overhangs the row above, below and before the mark,
 * so the row keeps its text height and nothing stands outside the card.
 */
export function ContentOverflowMenu(props: {
  label: string;
  actions?: readonly ContentAction[];
  inline?: boolean;
}) {
  let trigger: HTMLButtonElement | undefined;
  const rememberTrigger = (button: HTMLButtonElement) => { trigger = button; };
  return (
    <Show when={props.actions?.length}>
      <DropdownMenu modal={false} placement="bottom-end">
        <Show
          when={props.inline}
          fallback={
            <DropdownMenuTrigger
              ref={rememberTrigger}
              aria-label={props.label}
              class="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <IconDotsThree class="size-6" aria-hidden="true" />
            </DropdownMenuTrigger>
          }
        >
          <DropdownMenuTrigger
            ref={rememberTrigger}
            aria-label={props.label}
            class="group -my-2.5 -ms-3 inline-flex size-11 shrink-0 items-center justify-end rounded-full text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span class="grid size-8 place-items-center rounded-full group-hover:bg-muted">
              <IconDotsThree class="size-5" aria-hidden="true" />
            </span>
          </DropdownMenuTrigger>
        </Show>
        <DropdownMenuContent
          onEscapeKeyDown={() => {
            // A pointer-opened non-modal menu can leave focus on the page.
            // Restore only on Escape so an action can focus its own dialog.
            requestAnimationFrame(() => {
              if (trigger?.isConnected) trigger.focus({ preventScroll: true });
            });
          }}
        >
          <For each={props.actions}>
            {(action) => (
              <DropdownMenuItem
                as="button"
                disabled={action.disabled || action.busy}
                onSelect={() => {
                  if (!action.disabled && !action.busy) action.run();
                }}
              >
                <Show when={action.busy}><Spinner decorative class="me-2 size-4 shrink-0" /></Show>
                {action.label}
              </DropdownMenuItem>
            )}
          </For>
        </DropdownMenuContent>
      </DropdownMenu>
    </Show>
  );
}
