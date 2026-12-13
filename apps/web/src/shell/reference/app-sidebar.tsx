// Independently owned source copy. src/features/shell/app-sidebar/app-sidebar.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Updated to match Paper Parts/Shell/AppSidebar (D9Q-0) and Screens/Songs/YourSongs (ADM-0).
/** @jsxImportSource @solidjs/web */
import { For, Show } from "solid-js";
import { Dynamic, type JSX } from "@solidjs/web";

import { CommunityNavigation } from "./community-navigation.tsx";
import type {
  ApplicationNavigationScope,
  CommunityNavigationState,
  NavigationCommunity,
} from "./navigation-model.ts";
import { IconPerson, handleInitial } from "./profile-avatar.tsx";
import { ComingSoonRow, IconStorefront } from "./coming-soon.tsx";

import {
  Avatar,
  Button,
  IconBell,
  IconHouse,
  IconPlaylist,
  IconWallet,
  Type,
  cn,
} from "../../design-system.ts";

export interface SidebarItem {
  id: string;
  label: string;
  href?: string;
  iconKind?: "home" | "songs" | "wallet" | "profile" | "notifications" | "store";
  unread?: boolean;
  badge?: string;
  /** Listed before it opens: no link, marked Coming soon. */
  soon?: boolean;
}

export interface AppSidebarProps {
  activeItemId?: string;
  appearance?: "default" | "media";
  ariaLabel?: string;
  brandLabel?: string;
  homeAriaLabel?: string;
  primaryItems?: readonly SidebarItem[];
  communityState?: CommunityNavigationState;
  navigationScope?: ApplicationNavigationScope;
  communities?: readonly NavigationCommunity[];
  currentPath?: string;
  onNavigateCommunity?: (href: string) => void;
  onRetryCommunities?: () => void;
  class?: string;
  collapsed?: boolean;
  mediaAction?: JSX.Element;
  accountControl?: {
    readonly label: string;
    readonly displayName: string;
    readonly subtitle?: string | null;
    readonly handle?: string | null;
    readonly avatarSrc?: string | null;
    readonly avatarSeed?: string | null;
    readonly onClick: () => void;
  };
  signInAction?: {
    readonly onClick: () => void;
    readonly prepare: () => void;
    readonly preload: () => void;
    readonly busy?: boolean;
  };
  onHomeClick?: () => void;
  onNavigate?: (id: string) => void;
}

const sidebarIcons = {
  home: IconHouse,
  songs: IconPlaylist,
  wallet: IconWallet,
  profile: IconPerson,
  notifications: IconBell,
  store: IconStorefront,
};

function SidebarLink(props: {
  item: SidebarItem;
  active?: boolean;
  onNavigate?: (id: string) => void;
}) {
  const content = () => (
    <>
      <span aria-hidden="true" class="shrink-0">
        <Dynamic
          component={sidebarIcons[props.item.iconKind ?? "profile"]}
          class="size-5"
        />
      </span>
      <Type as="span" variant="body" class="min-w-0 truncate">
        {props.item.label}
      </Type>
      <Show when={props.item.unread}>
        <span
          aria-hidden="true"
          class="size-2 shrink-0 rounded-full bg-primary"
        />
      </Show>
    </>
  );
  const classes = () =>
    cn(
      "flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-start text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      props.active && "bg-sidebar-accent text-sidebar-accent-foreground",
    );
  return (
    <Show
      when={!props.item.soon}
      fallback={
        <ComingSoonRow
          icon={<Dynamic component={sidebarIcons[props.item.iconKind ?? "profile"]} class="size-5" />}
          label={props.item.label}
        />
      }
    >
      <Show
        when={props.item.href}
        fallback={
          <button
            aria-current={props.active ? "page" : undefined}
            class={classes()}
            onClick={() => props.onNavigate?.(props.item.id)}
            type="button"
          >
            {content()}
          </button>
        }
      >
        <a
          href={props.item.href}
          aria-current={props.active ? "page" : undefined}
          class={classes()}
          onClick={(event) => {
            if (
              !props.onNavigate ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            props.onNavigate(props.item.id);
          }}
        >
          {content()}
        </a>
      </Show>
    </Show>
  );
}

export function AppSidebar(props: AppSidebarProps) {
  return (
    <aside
      aria-label={props.ariaLabel ?? props.brandLabel ?? "Navigation"}
      class={cn(
        "flex min-h-0 w-[15.5rem] shrink-0 flex-col border-e border-sidebar-border bg-sidebar p-4 text-sidebar-foreground",
        props.collapsed && "w-20 px-2",
        props.class,
      )}
    >
      <Show when={props.brandLabel}>
        {(label) => (
          <button
            aria-label={props.homeAriaLabel ?? "Go to home"}
            class="mb-5 flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={props.onHomeClick}
            type="button"
          >
            <Show when={!props.collapsed}>
              <Type as="span" variant="h4" class="tracking-wide">
                {label()}
              </Type>
            </Show>
          </button>
        )}
      </Show>
      <Show when={props.mediaAction && !props.collapsed}>
        <div class="mb-4">{props.mediaAction}</div>
      </Show>
      <nav
        aria-label="Main navigation"
        class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto"
      >
        <Show when={props.primaryItems?.length}>
          <div class="flex flex-col gap-1">
            <For each={props.primaryItems}>
              {(item) => (
                <SidebarLink
                  active={props.activeItemId === item.id}
                  item={item}
                  onNavigate={props.onNavigate}
                />
              )}
            </For>
          </div>
        </Show>
        <Show
          when={
            props.navigationScope?.kind === "community" ||
            (props.communityState && props.communityState.kind !== "hidden")
          }
        >
          <CommunityNavigation
            state={props.communityState ?? { kind: "hidden" }}
            scope={props.navigationScope}
            communities={props.communities}
            currentPath={props.currentPath}
            onNavigate={(href) => props.onNavigateCommunity?.(href)}
            onRetry={() => props.onRetryCommunities?.()}
          />
        </Show>
      </nav>
      <Show
        when={!props.collapsed && (props.accountControl || props.signInAction)}
      >
        <div class="mt-4 border-t border-sidebar-border pt-4">
          <Show
            keyed
            when={props.accountControl}
            fallback={
              <Button
                class="w-full"
                disabled={props.signInAction?.busy}
                aria-busy={props.signInAction?.busy ? "true" : undefined}
                onClick={() => props.signInAction?.onClick()}
                onFocus={() => props.signInAction?.prepare()}
                onPointerDown={() => props.signInAction?.prepare()}
                onPointerEnter={() => props.signInAction?.preload()}
              >
                Sign in
              </Button>
            }
          >
            {(account) => {
              const initial = () =>
                handleInitial(
                  account.handle ??
                    account.avatarSeed ??
                    (account.displayName !== "Profile"
                      ? account.displayName
                      : undefined),
                );
              const subtitle = () => account.subtitle ?? account.handle;
              return (
                <button
                  aria-haspopup="dialog"
                  onClick={account.onClick}
                  type="button"
                  class="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-start hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span aria-hidden="true" class="shrink-0">
                    <Show
                      when={account.avatarSrc || initial()}
                      fallback={
                        <Avatar
                          fallback={account.displayName}
                          fallbackIcon={
                            <IconPerson class="size-5 text-secondary-foreground" />
                          }
                          size="sm"
                        />
                      }
                    >
                      <Avatar
                        fallback={account.displayName}
                        fallbackSeed={initial()}
                        src={account.avatarSrc ?? undefined}
                        size="sm"
                      />
                    </Show>
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-base font-semibold leading-6 text-sidebar-foreground">
                      {account.displayName}
                    </span>
                    <Show when={subtitle()}>
                      <span class="block truncate text-sm leading-5 text-muted-foreground">
                        {subtitle()}
                      </span>
                    </Show>
                  </span>
                </button>
              );
            }}
          </Show>
        </div>
      </Show>
    </aside>
  );
}

export function SidebarContent(props: {
  children: JSX.Element;
  class?: string;
}) {
  return (
    <div class={cn("min-h-screen min-w-0 flex-1 bg-background", props.class)}>
      {props.children}
    </div>
  );
}
