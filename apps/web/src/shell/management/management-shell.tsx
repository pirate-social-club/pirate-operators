// Adapted from pirate-web-solid
// src/features/community/owner-settings/community-management-shell.tsx @ c4c24223.
// Reduced to the launch sections; presentation follows Paper
// Screens/Community/Management, launch groups.
import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import {
  CommunityAvatar,
  IconArrowLeft,
  IconButton,
  IconCaretRight,
  IconX,
  MobilePageHeader,
  Type,
  cn,
} from "../../design-system.ts";

export type ManagementSection =
  | "queue"
  | "hidden"
  | "profile"
  | "address"
  | "links"
  | "rewards"
  | "elevenlabs"
  | "storage"
  | "genius"
  | "openrouter"
  | "trivia"
  | "telegram";

export interface ManagementSectionItem {
  readonly id: ManagementSection;
  readonly label: string;
  /** Things waiting for the owner. Zero is left out. */
  readonly count?: number;
  /** The phone shows this status. The desktop also shows the owner’s trivia credit. */
  readonly value?: string;
}

export interface ManagementGroup {
  readonly label: string;
  readonly items: readonly ManagementSectionItem[];
}

export interface ManagementShellProps {
  readonly communityId: string;
  readonly communityName: string;
  readonly communityAvatarSrc?: string | null;
  readonly groups: readonly ManagementGroup[];
  /** `null` is the phone's list of sections. */
  readonly active: ManagementSection | null;
  /** Names a page inside a section, such as one song. */
  readonly title?: string;
  /** A question replacing the section heading, with its own desktop Cancel. */
  readonly question?: string;
  /** A short mark beside the heading, such as "Test money". */
  readonly badge?: string;
  readonly onSection: (section: ManagementSection) => void;
  /** Steps back one page. */
  readonly onBack: () => void;
  /** Returns to the community. */
  readonly onExit: () => void;
  readonly children?: JSX.Element;
}

function Badge(props: { text: string }) {
  return (
    <span class="whitespace-nowrap rounded-full border border-border-soft px-3 py-1 text-sm font-medium text-muted-foreground">
      {props.text}
    </span>
  );
}

/** The sections as a grouped list: how a phone reaches one. */
function SectionList(props: Pick<ManagementShellProps, "groups" | "onSection">) {
  return (
    <nav aria-label="Management sections" class="flex flex-col gap-6">
      <For each={props.groups}>{(group) => (
      <section class="flex flex-col gap-2">
      <h2 class="text-sm font-medium text-muted-foreground">{group.label}</h2>
      <ul class="flex flex-col divide-y divide-border-soft overflow-hidden rounded-xl bg-card">
        <For each={group.items}>
          {(item) => (
            <li>
              <button
                type="button"
                class="flex w-full items-center gap-3 px-4 py-3 text-start hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => props.onSection(item.id)}
              >
                <span class="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                <Show when={item.count || item.value}>
                  <span class="truncate tabular-nums text-muted-foreground">{item.count || item.value}</span>
                </Show>
                <IconCaretRight class="size-5 shrink-0 text-muted-foreground" />
              </button>
            </li>
          )}
        </For>
      </ul>
      </section>
      )}</For>
    </nav>
  );
}

/**
 * Management owns the whole viewport. Its sidebar, heading and way out replace
 * the application chrome, which the route policy already suppresses.
 */
export function ManagementShell(props: ManagementShellProps) {
  const heading = () =>
    props.question ?? props.title ??
    props.groups.flatMap((group) => group.items).find((item) => item.id === props.active)?.label ??
    props.communityName;
  return (
    <div class="flex min-h-dvh bg-background text-foreground" data-management-shell>
      <aside aria-label="Management sidebar" class="sticky top-0 hidden h-dvh w-72 shrink-0 flex-col gap-6 overflow-y-auto border-e border-border-soft px-4 py-5 md:flex">
        <div class="flex items-center gap-2">
          <IconButton aria-label="Close management" variant="ghost" onClick={() => props.onExit()}>
            <IconX class="size-5" />
          </IconButton>
          <CommunityAvatar
            avatarSrc={props.communityAvatarSrc}
            class="size-6 shrink-0"
            communityId={props.communityId}
            displayName={props.communityName}
          />
          <span class="min-w-0 truncate font-semibold">{props.communityName}</span>
        </div>
        <nav aria-label="Management" class="flex flex-col gap-5">
          <For each={props.groups}>{(group) => (
          <section>
          <h2 class="px-3 pb-1 text-sm font-medium text-muted-foreground">{group.label}</h2>
          <ul class="flex flex-col gap-0.5">
            <For each={group.items}>
              {(item) => (
                <li>
                  <button
                    type="button"
                    aria-current={item.id === props.active ? "page" : undefined}
                    class={cn(
                      "flex h-10 w-full items-center gap-3 rounded-xl px-3 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      item.id === props.active ? "bg-sidebar-accent font-medium" : "hover:bg-muted/60",
                    )}
                    onClick={() => props.onSection(item.id)}
                  >
                    <span class="min-w-0 flex-1 truncate">{item.label}</span>
                    <Show when={item.count || ((item.id === "trivia" || item.id === "genius" || item.id === "openrouter") && item.value)}>
                      <span class="shrink-0 text-sm tabular-nums text-muted-foreground">{item.count || item.value}</span>
                    </Show>
                  </button>
                </li>
              )}
            </For>
          </ul>
          </section>
          )}</For>
        </nav>
      </aside>

      <div class="flex min-w-0 flex-1 flex-col">
        <MobilePageHeader
          class="sticky md:hidden"
          density="compact"
          title={heading()}
          titleAvatarFallback={props.active === null ? props.communityName : undefined}
          titleAvatarSeed={props.communityId}
          titleAvatarSrc={props.active === null ? props.communityAvatarSrc : undefined}
          closeAriaLabel="Close management"
          onCloseClick={props.active === null ? () => props.onExit() : undefined}
          onBackClick={() => props.onBack()}
          trailingAction={props.badge ? <Badge text={props.badge} /> : undefined}
        />
        <main class="flex min-w-0 flex-1 flex-col p-5 [--state-above:calc(env(safe-area-inset-top)_+_4.75rem)] [--state-below:1.25rem] md:p-8 md:[--state-above:5.5rem]">
          <div class="flex w-full max-w-[640px] flex-1 flex-col gap-6">
            {/* The phone header shows this name; only one h1 exists. */}
            <div class="flex items-center gap-2 max-md:sr-only">
              <Show when={props.title}>
                <IconButton
                  aria-label="Back"
                  class="-ms-2 max-md:hidden"
                  variant="ghost"
                  onClick={() => props.onBack()}
                >
                  <IconArrowLeft class="size-5" />
                </IconButton>
              </Show>
              <Type as="h1" variant="h2">{heading()}</Type>
              <Show when={props.badge}>
                {(badge) => (
                  <span class="ms-auto max-md:hidden">
                    <Badge text={badge()} />
                  </span>
                )}
              </Show>
            </div>
            <Show
              when={props.active !== null}
              fallback={<SectionList groups={props.groups} onSection={props.onSection} />}
            >
              {props.children}
            </Show>
          </div>
        </main>
      </div>
    </div>
  );
}
