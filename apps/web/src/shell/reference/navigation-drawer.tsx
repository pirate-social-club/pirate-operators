// Independently owned source copy @ c7cb87835a1858a1955c820b03d566365e6d42db
// Exact source and dependency differences: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
import { Show } from "solid-js";
import { CommunityNavigation } from "./community-navigation.tsx";
import { ComingSoonRow, IconStorefront } from "./coming-soon.tsx";
import {
  notificationsNavigation,
  type CommunityNavigationState,
  type NavigationCommunity,
  type ApplicationNavigationScope,
} from "./navigation-model.ts";

export interface NavigationDrawerProps {
  readonly state: CommunityNavigationState;
  readonly scope?: ApplicationNavigationScope;
  readonly communities?: readonly NavigationCommunity[];
  readonly currentPath?: string;
  readonly onNavigate: (href: string) => void;
  readonly onRetry: () => void;
  readonly notificationsHref?: string;
  /** List the Store as Coming soon until it opens. */
  readonly storeComingSoon?: boolean;
}

/** Phone tabs carry For You, Your Songs, Wallet, Notifications, and Profile; this drawer carries communities. */
export function NavigationDrawer(props: NavigationDrawerProps) {
  return (
    <nav
      aria-label="Community navigation"
      class="flex h-full min-h-0 flex-col gap-6 overflow-y-auto p-4 pt-[calc(env(safe-area-inset-top)+3.5rem)]"
    >
      <Show when={props.storeComingSoon}>
        <ComingSoonRow
          class="min-h-11"
          icon={<IconStorefront class="size-5" />}
          label="Store"
        />
      </Show>
      <Show when={props.notificationsHref}>
        <a
          class="flex min-h-11 items-center rounded-lg px-3 py-2 text-sidebar-foreground hover:bg-sidebar-accent"
          href={props.notificationsHref}
          aria-current={
            props.currentPath === props.notificationsHref ? "page" : undefined
          }
          onClick={(event) => {
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            if (props.notificationsHref)
              props.onNavigate(props.notificationsHref);
          }}
        >
          {notificationsNavigation.label}
        </a>
      </Show>
      <CommunityNavigation
        state={props.state}
        scope={props.scope}
        communities={props.communities}
        currentPath={props.currentPath}
        onNavigate={props.onNavigate}
        onRetry={props.onRetry}
      />
    </nav>
  );
}
