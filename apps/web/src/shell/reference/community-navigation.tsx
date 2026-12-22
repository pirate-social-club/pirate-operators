// Independently owned source copy. src/features/shell/community-navigation.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Adapter differences: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
/** @jsxImportSource @solidjs/web */
import { For, Show, createUniqueId } from "solid-js";
import { CommunityAvatar, Type, cn } from "../../design-system.ts";
import {
  type NavigationCommunity,
  type ApplicationNavigationScope,
} from "./navigation-model.ts";

export interface CommunityNavigationProps {
  readonly scope?: ApplicationNavigationScope;
  readonly communities?: readonly NavigationCommunity[];
  readonly currentPath?: string;
  readonly onNavigate: (href: string) => void;
}

function CommunityLink(props: {
  community: NavigationCommunity;
  currentPath?: string;
  onNavigate: (href: string) => void;
}) {
  const content = () => (
    <>
      <span aria-hidden="true">
        <CommunityAvatar
          avatarSrc={props.community.avatarSrc}
          communityId={props.community.communityId}
          displayName={props.community.displayName}
          size="xs"
        />
      </span>
      <Type as="span" class="min-w-0 flex-1 truncate">
        {props.community.displayName}
      </Type>
    </>
  );
  const classes = () =>
    cn(
      "flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      props.currentPath === props.community.href && "bg-sidebar-accent",
    );
  return (
    <li>
      <Show
        when={props.community.href}
        fallback={<span class={cn(classes(), "opacity-60")}>{content()}</span>}
      >
        {(href) => (
          <a
            class={classes()}
            href={href()}
            title={props.community.displayName}
            aria-current={props.currentPath === href() ? "page" : undefined}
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
              props.onNavigate(href());
            }}
          >
            {content()}
          </a>
        )}
      </Show>
    </li>
  );
}

/** Community apps list only communities already known to this host (no cross-community discovery). */
export function CommunityNavigation(props: CommunityNavigationProps) {
  const id = createUniqueId();
  return (
    <Show when={props.scope?.kind === "community" ? props.scope : undefined}>
      {(scope) => {
        const knownCommunities = () => {
          if (props.communities?.length) return props.communities;
          const current = scope().community;
          return current.displayName.trim() ? [current] : [];
        };
        return (
          <div class="flex flex-col gap-6">
            <Show when={knownCommunities().length > 0}>
              <section aria-labelledby={`${id}-communities`}>
                <div class="flex min-h-11 items-center justify-between gap-1 ps-3">
                  <Type
                    as="h2"
                    id={`${id}-communities`}
                    variant="overline"
                    class="text-xs font-medium tracking-[0.025em] uppercase text-sidebar-foreground"
                  >
                    Communities
                  </Type>
                </div>
                <ul class="flex flex-col gap-1">
                  <For each={knownCommunities()}>
                    {(community) => (
                      <CommunityLink
                        community={community}
                        currentPath={props.currentPath}
                        onNavigate={props.onNavigate}
                      />
                    )}
                  </For>
                </ul>
              </section>
            </Show>
            <Show when={scope().moderationHref}>
              {(href) => (
                <section aria-labelledby={`${id}-moderator`}>
                  <Type
                    as="h2"
                    id={`${id}-moderator`}
                    variant="overline"
                    class="px-3 pb-2 text-xs tracking-wide text-sidebar-foreground"
                  >
                    Moderator
                  </Type>
                  <ul>
                    <CommunityLink
                      community={{
                        ...scope().community,
                        displayName: "Moderation",
                        href: href(),
                      }}
                      currentPath={props.currentPath}
                      onNavigate={props.onNavigate}
                    />
                  </ul>
                </section>
              )}
            </Show>
          </div>
        );
      }}
    </Show>
  );
}
