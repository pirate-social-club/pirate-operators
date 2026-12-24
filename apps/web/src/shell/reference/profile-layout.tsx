// Independently owned source copy. src/features/profiles/profile-page/profile-layout.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Adapter differences: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
import { createEffect, createSignal, For, Show } from "solid-js";
import { getRequestEvent, type JSX } from "@solidjs/web";
import {
  createMediaQuery,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconArrowLeft,
  IconDotsThree,
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
  Type,
} from "../../design-system.ts";
// Settings are supplied by the community adapter, not centralized services.

export interface ProfileMoreAction {
  readonly id: "share" | "settings" | "sign-out";
  readonly label: string;
  readonly run: () => void;
}

export interface ProfileLayoutProps {
  readonly name: string;
  readonly handle?: string | null;
  readonly communityName?: string;
  readonly personaId?: string;
  readonly avatarRef?: string | null;
  readonly coverRef?: string | null;
  readonly servingOrigin?: string;
  readonly bio?: string | null;
  readonly names?: readonly string[];
  readonly children?: JSX.Element;
  readonly settingsControl?: JSX.Element;
  /** From md up the control stands at the right of the name, with the bio below. */
  readonly controlBesideName?: boolean;
  readonly onBack?: () => void;
  readonly moreActions?: readonly ProfileMoreAction[];
}

const coverOverlayButtonClass =
  "grid size-10 shrink-0 place-items-center rounded-full bg-background/75 text-foreground backdrop-blur-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function ProfileMoreMenu(props: { actions: readonly ProfileMoreAction[] }) {
  const [sheetOpen, setSheetOpen] = createSignal(false, { ownedWrite: true });
  const [menuOpen, setMenuOpen] = createSignal(false, { ownedWrite: true });
  const desktop = createMediaQuery("(min-width: 768px)");
  createEffect(desktop, (wide, previous) => {
    if (previous !== undefined && wide !== previous) {
      setMenuOpen(false);
      setSheetOpen(false);
    }
  });
  return (
    <div class="shrink-0">
      <div class="hidden md:block">
        <DropdownMenu
          open={menuOpen()}
          onOpenChange={setMenuOpen}
          placement="bottom-end"
          gutter={4}
        >
          <DropdownMenuTrigger
            aria-label="More profile options"
            class={coverOverlayButtonClass}
            data-profile-more="menu"
          >
            <IconDotsThree class="size-5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            aria-label="More profile options"
            class="w-[208px] rounded-[var(--radius-lg)] p-1 shadow-none outline-none"
            data-profile-more-content="menu"
          >
            <For each={props.actions}>
              {(action) => (
                <DropdownMenuItem
                  class="h-10 rounded-[var(--radius-md)] px-3 py-0 text-base leading-6"
                  data-profile-more-action={action.id}
                  onSelect={() => action.run()}
                >
                  {action.label}
                </DropdownMenuItem>
              )}
            </For>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div class="md:hidden">
        <Sheet open={sheetOpen()} onOpenChange={setSheetOpen}>
          <SheetTrigger
            aria-label="More profile options"
            class={coverOverlayButtonClass}
            data-profile-more="sheet"
          >
            <IconDotsThree class="size-5" />
          </SheetTrigger>
          {/* Preserves visible close control on phone sheets (ruling 2026-10-16). */}
          <SheetContent
            side="bottom"
            class="flex flex-col gap-0 rounded-t-[var(--radius-sheet)] bg-background px-5 pb-[calc(env(safe-area-inset-bottom)+1.25rem)] pt-3 shadow-none"
            data-profile-more-content="sheet"
          >
            <div
              class="flex h-11 shrink-0 justify-center"
              data-profile-more-header
            >
              <div
                aria-hidden="true"
                class="h-1.5 w-12 rounded-full bg-border"
              />
            </div>
            <SheetTitle class="sr-only">More profile options</SheetTitle>
            <div
              role="group"
              aria-label="More profile options"
              class="flex flex-col"
            >
              <For each={props.actions}>
                {(action, index) => (
                  <button
                    type="button"
                    class={`flex shrink-0 items-center text-start text-base leading-6 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${index() === 0 ? "h-14 pt-2" : "h-12 border-t border-border-soft"}`}
                    data-profile-more-action={action.id}
                    onClick={() => {
                      setSheetOpen(false);
                      action.run();
                    }}
                  >
                    {action.label}
                  </button>
                )}
              </For>
            </div>
          </SheetContent>
        </Sheet>
      </div>
    </div>
  );
}

/** Profile media stays on the serving host, including cached public SSR. */
export function profileMediaUrl(
  reference: string | null | undefined,
  servingOrigin: string | undefined,
): string | undefined {
  if (!reference || !servingOrigin) return undefined;
  try {
    const origin = new URL(servingOrigin);
    const resolved = new URL(reference, origin);
    return (origin.protocol === "https:" || origin.protocol === "http:") &&
      resolved.origin === origin.origin
      ? resolved.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One profile page for both routes, after the Paper Profile sheet: a cover
 * across the page, then one column (640px on desktop, 20px gutters) holding
 * the identity block, the viewer's action and the posts feed.
 *
 * The label is the handle when there is one, otherwise the name, matching the
 * post card's author label. The community under it is the one being visited.
 */
export function ProfileLayout(props: ProfileLayoutProps) {
  const servingOrigin = () => {
    if (props.servingOrigin) return props.servingOrigin;
    const event = getRequestEvent();
    return event
      ? new URL(event.request.url).origin
      : typeof location === "undefined"
        ? undefined
        : location.origin;
  };
  const avatar = () => profileMediaUrl(props.avatarRef, servingOrigin());
  const cover = () => profileMediaUrl(props.coverRef, servingOrigin());
  const handle = () => props.handle?.trim() || undefined;
  const label = () => handle() ?? props.name;
  return (
    <section class="flex w-full min-w-0 flex-col" data-profile-layout>
      <div
        class="relative h-36 w-full overflow-hidden bg-muted md:h-[200px]"
        data-profile-cover
      >
        <Show when={cover()}>
          {(source) => (
            <img src={source()} alt="" class="size-full object-cover" />
          )}
        </Show>
        <Show when={props.onBack}>
          {(onBack) => (
            <div class="absolute left-3 top-3">
              <button
                type="button"
                aria-label="Back"
                class={coverOverlayButtonClass}
                onClick={() => onBack()()}
              >
                <IconArrowLeft class="size-5 rtl:rotate-180" />
              </button>
            </div>
          )}
        </Show>
        <Show when={props.moreActions?.length}>
          <div class="absolute right-3 top-3">
            <ProfileMoreMenu actions={props.moreActions!} />
          </div>
        </Show>
      </div>
      <div class="mx-auto flex w-full min-w-0 max-w-[640px] flex-col">
        <section
          aria-label="Profile"
          class="flex flex-col gap-4 border-b border-border-soft px-5 pb-4 pt-5"
        >
          <div class="flex flex-wrap items-center gap-3">
            <div class="grid size-20 shrink-0 place-items-center overflow-hidden rounded-full bg-secondary">
              <Show
                when={avatar()}
                fallback={
                  <span
                    aria-hidden="true"
                    class="text-2xl font-semibold leading-6 text-foreground"
                  >
                    {label().slice(0, 1).toUpperCase()}
                  </span>
                }
              >
                {(source) => (
                  <img src={source()} alt="" class="size-full object-cover" />
                )}
              </Show>
            </div>
            <div class="flex min-w-0 flex-1 basis-0 flex-col gap-1">
              <Type
                as="h1"
                variant="h2"
                class="break-words leading-8"
                data-profile-handle={handle()}
              >
                {label()}
              </Type>
              <Show when={props.communityName?.trim()}>
                {(community) => (
                  <Type variant="caption" class="truncate text-sm">
                    {community()}
                  </Type>
                )}
              </Show>
            </div>
            <Show when={props.bio}>
              {(bio) => (
                <Type
                  as="p"
                  variant="body"
                  class="basis-full whitespace-pre-wrap break-words md:order-1"
                >
                  {bio()}
                </Type>
              )}
            </Show>
            <Show when={props.names?.length}>
              <section
                aria-labelledby="profile-names-heading"
                class="flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 md:order-1"
              >
                <Type
                  as="h2"
                  variant="label"
                  class="text-sm"
                  id="profile-names-heading"
                >
                  Names
                </Type>
                <ul aria-label="Names" class="flex flex-wrap gap-x-3 gap-y-1">
                  <For each={props.names}>
                    {(name) => (
                      <li>
                        <Type variant="caption" class="break-all text-sm">
                          {name}
                        </Type>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>
            <div
              class={`mt-1 flex basis-full gap-3 empty:hidden ${props.controlBesideName ? "md:mt-0 md:shrink-0 md:basis-auto" : "md:order-1"}`}
            >
              {props.settingsControl}
            </div>
          </div>
        </section>
        <div class="px-5">{props.children}</div>
      </div>
    </section>
  );
}
