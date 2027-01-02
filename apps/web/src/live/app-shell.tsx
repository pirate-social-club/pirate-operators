import { askBeforeLeaving } from "./live-hold.ts";
import { Show, createEffect, createSignal, lazy } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  AppHeader,
  Button,
  cn,
  IconButton,
  IconList,
  Spinner,
  Toaster,
  Type,
  createMediaQuery,
} from "../design-system.ts";
import {
  AppSidebar,
  SidebarContent,
  type SidebarItem,
} from "../shell/reference/app-sidebar.tsx";
import type { NavigationCommunity } from "../shell/reference/navigation-model.ts";
import { safeAccountHandle } from "../shell/reference/profile-avatar.tsx";
import { fallbackUserName } from "../shell/fallback-name.ts";
import { MobileFooterNav } from "../shell/reference/mobile-footer-nav.tsx";
import { communityChrome } from "../shell/chrome-adapter.ts";
import {
  createDelayedLoading,
  DeferredFeatureBoundary,
  restoreFocus,
} from "../ui/deferred-feature-boundary.tsx";
import { fragmentNavigationHref, type AppView } from "../shell/routing.ts";
import { loadOnce } from "./load-once.ts";

const loadMobileNavDrawer = loadOnce(() => import("./mobile-nav-drawer.tsx"));
const LazyMobileNavDrawer = lazy(loadMobileNavDrawer, {
  export: "MobileNavDrawer",
});

/** Assembly of the actual AppSidebar/AppHeader/MobileFooterNav components.
 * Layout and drawer lifecycle: c7cb8783 ApplicationChrome (media-shell.tsx).
 * Session, destinations and capability inputs are the decentralized adapter.
 */
// The dot belongs to the middle of a toast's one line.
const ONE_LINE_TOASTS = "[&_span[aria-hidden]]:mt-2";

export function CommunityAppShell(props: {
  name: string;
  communityId: string;
  publicProfileAuthor?: string;
  ownPublicProfile?: boolean;
  view: AppView;
  /** Route identity (pathname + hash) so every page change closes the drawer. */
  routeKey?: string;
  /** The page is one full screen of video, under the phone's header and tabs. */
  fullScreen?: boolean;
  walletPage: boolean;
  practiceOpen: boolean;
  signedIn: boolean;
  /** Something new waits on the Notifications page. */
  notificationsUnread?: boolean;
  ready: boolean;
  busy: boolean;
  canSignIn: boolean;
  /** The community could not load. The page then offers no Sign in of its own, so a
   * phone's header has it, also on a page that otherwise draws its own header. */
  couldNotLoad?: boolean;
  accountHandle?: string | null;
  accountAvatarSrc?: string | null;
  accountSeed?: string;
  communities?: readonly NavigationCommunity[];
  /** The community's chosen avatar, beside its name in the sidebar. */
  communityAvatarSrc?: string | null;
  /** List the Store in the sidebar as Coming soon. */
  storeComingSoon?: boolean;
  onSignIn: () => void;
  onPreloadSignIn?: () => void;
  composing?: boolean;
  children: JSX.Element;
}) {
  const [menuOpen, setMenuOpen] = createSignal(false, { ownedWrite: true });
  const [menuLoaded, setMenuLoaded] = createSignal(false, { ownedWrite: true });
  const [menuError, setMenuError] = createSignal(false, { ownedWrite: true });
  const menuBusy = createDelayedLoading(
    () => menuOpen() && !menuLoaded() && !menuError(),
  );
  let menuTrigger: HTMLButtonElement | undefined;
  let pendingNavigation: string | undefined;
  createEffect(
    () => menuOpen(),
    (open) => {
      if (!open) {
        setMenuError(false);
        return;
      }
      if (menuLoaded()) return;
      let alive = true;
      void loadMobileNavDrawer().then(
        () => {
          if (alive) setMenuLoaded(true);
        },
        () => undefined,
      );
      return () => {
        alive = false;
      };
    },
  );
  const navigate = (href: string) => {
    if (askBeforeLeaving()) return;
    location.assign(fragmentNavigationHref(href, new URL(location.href)));
  };
  const go = (href: string) => {
    if (menuOpen()) {
      pendingNavigation = href;
      setMenuOpen(false);
      return;
    }
    navigate(href);
  };
  const afterMenuClose = (event: Event) => {
    event.preventDefault();
    menuTrigger?.focus({ preventScroll: true });
    const href = pendingNavigation;
    pendingNavigation = undefined;
    if (href) requestAnimationFrame(() => navigate(href));
  };
  createEffect(
    () => props.practiceOpen,
    (open) => {
      if (open) setMenuOpen(false);
    },
  );
  const policy = () =>
    communityChrome(
      props.view,
      location.pathname,
      props.practiceOpen,
      props.communityId,
      props.publicProfileAuthor,
      props.ownPublicProfile,
    );
  const signInInHeader = () =>
    props.couldNotLoad === true && !props.signedIn && props.ready && props.canSignIn;
  // The failed Settings page still has a header of its own.
  const hideMobileHeader = () =>
    policy().hideMobileHeader && !(signInInHeader() && props.view !== "settings");
  // ApplicationChrome highlights Home for the community's own home route.
  // All other routes keep the exact copied policy (including no active song tab).
  const active = () =>
    !props.walletPage && (props.view === "home" || props.view === "publish")
      ? "home"
      : policy().activeItemId;
  const mobileActive = () =>
    !props.walletPage && (props.view === "home" || props.view === "publish")
      ? ("home" as const)
      : policy().mobileActiveItem;
  const desktop = createMediaQuery("(min-width: 768px)");
  createEffect(
    () =>
      `${props.view}|${props.walletPage}|${props.publicProfileAuthor ?? ""}|${props.routeKey ?? ""}`,
    (_, previous) => {
      if (previous !== undefined) setMenuOpen(false);
    },
  );
  createEffect(desktop, (wide, previous) => {
    if (wide && previous === false) setMenuOpen(false);
  });
  const memberHandle = () =>
    props.signedIn
      ? (safeAccountHandle(props.accountHandle) ??
        safeAccountHandle(props.accountSeed) ??
        (props.accountSeed ? fallbackUserName(props.accountSeed) : undefined))
      : undefined;
  const knownCommunities = (): readonly NavigationCommunity[] =>
    props.communities?.length
      ? props.communities
      : props.name.trim()
        ? [
            {
              communityId: props.communityId || "current",
              displayName: props.name,
              href: "/#/community",
              avatarSrc: props.communityAvatarSrc,
            },
          ]
        : [];
  const items = (): SidebarItem[] => [
    { id: "home", label: "For You", href: "/#/", iconKind: "home" },
    { id: "songs", label: "Your songs", href: "/#/songs", iconKind: "songs" },
    { id: "wallet", label: "Wallet", href: "/wallet", iconKind: "wallet" },
    {
      id: "notifications",
      label: "Notifications",
      href: "/#/notifications",
      iconKind: "notifications",
      unread: props.notificationsUnread,
    },
    {
      id: "profile",
      label: "Profile",
      href: "/#/account",
      iconKind: "profile",
    },
    ...(props.storeComingSoon
      ? [{ id: "store", label: "Store", iconKind: "store" as const, soon: true }]
      : []),
  ];
  const navigateItem = (id: string) => {
    const href = items().find((item) => item.id === id)?.href;
    if (href) go(href);
  };
  const menuButton = (className: string) => (
    <IconButton
      ref={(element: HTMLButtonElement) => {
        menuTrigger = element;
      }}
      aria-label="Open navigation"
      aria-expanded={menuOpen() ? "true" : "false"}
      aria-haspopup="dialog"
      aria-busy={menuBusy() ? "true" : undefined}
      onClick={() => {
        setMenuError(false);
        setMenuOpen(true);
      }}
      variant="ghost"
      class={className}
    >
      <Show when={menuBusy()} fallback={<IconList class="size-6" />}>
        <Spinner size="sm" />
      </Show>
    </IconButton>
  );
  const sidebar = (mobile: boolean) => (
    <AppSidebar
      class={
        mobile ? "h-full w-full border-0" : "sticky top-0 hidden h-dvh md:flex"
      }
      ariaLabel={props.name || "Navigation"}
      activeItemId={active()}
      primaryItems={items()}
      onHomeClick={() => go("/#/")}
      onNavigate={navigateItem}
      onNavigateCommunity={go}
      communities={knownCommunities()}
      currentPath={
        props.view === "community" || props.view === "song"
          ? "/#/community"
          : undefined
      }
      navigationScope={{
        kind: "community",
        community: {
          communityId: props.communityId,
          displayName: props.name,
          avatarSrc: props.communityAvatarSrc,
          href: "/#/community",
        },
      }}
      signInAction={
        !props.signedIn && props.ready && props.canSignIn
          ? {
              onClick: props.onSignIn,
              prepare: () => {},
              preload: () => props.onPreloadSignIn?.(),
              busy: props.busy,
            }
          : undefined
      }
      accountControl={
        props.signedIn
          ? {
              label: "Profile",
              displayName: memberHandle() ?? "Profile",
              subtitle: props.name || undefined,
              avatarSrc: props.accountAvatarSrc,
              avatarSeed: memberHandle(),
              onClick: () => go("/#/account"),
            }
          : undefined
      }
    />
  );
  return (
    <Show when={policy().mode !== "bare"} fallback={<>{props.children}<Toaster class={ONE_LINE_TOASTS} /></>}>
      <div
        class="min-h-screen bg-background text-foreground"
        data-application-chrome
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          const anchor = (event.target as Element).closest?.(
            "a[href]",
          ) as HTMLAnchorElement | null;
          if (
            !anchor ||
            anchor.hasAttribute("download") ||
            (anchor.target && anchor.target !== "_self")
          )
            return;
          const href = anchor.getAttribute("href")!;
          const destination = fragmentNavigationHref(
            href,
            new URL(location.href),
          );
          if (destination !== href) anchor.setAttribute("href", destination);
        }}
        data-media-shell
        data-shell-mode={policy().mode}
        data-shell-auth={
          !props.ready
            ? "resolving"
            : props.signedIn
              ? "authenticated"
              : "anonymous"
        }
      >
        <nav aria-label="Skip links">
          <a
            class="app-skip"
            href="#app-content"
            inert={props.practiceOpen}
            onClick={(event) => {
              event.preventDefault();
              document.getElementById("app-content")?.focus();
            }}
          >
            Skip to content
          </a>
        </nav>
        <div class="flex min-h-screen">
          <div class="hidden md:block" inert={props.practiceOpen}>
            {sidebar(false)}
          </div>
          <Show when={menuOpen() || menuLoaded()}>
            <DeferredFeatureBoundary
              feature="Navigation"
              loadingFallback={null}
              exitLabel="Close"
              onError={() =>
                queueMicrotask(() => {
                  setMenuLoaded(false);
                  setMenuError(true);
                })
              }
              onExit={() => {
                setMenuOpen(false);
                setMenuLoaded(false);
                setMenuError(false);
                restoreFocus(menuTrigger);
              }}
              class="fixed inset-0 z-50 flex items-center justify-center bg-background/95 px-5 py-8"
            >
              <LazyMobileNavDrawer
                open={menuOpen()}
                onOpenChange={setMenuOpen}
                onCloseAutoFocus={afterMenuClose}
                communities={knownCommunities()}
                storeComingSoon={props.storeComingSoon}
                scope={{
                  kind: "community",
                  community: {
                    communityId: props.communityId,
                    displayName: props.name,
                    avatarSrc: props.communityAvatarSrc,
                    href: "/#/community",
                  },
                }}
                currentPath={
                  props.view === "community" ||
                  (props.view === "home" && !props.fullScreen)
                    ? "/#/community"
                    : undefined
                }
                onNavigate={go}
              />
            </DeferredFeatureBoundary>
          </Show>
          <SidebarContent
            class={
              props.composing || props.fullScreen || policy().hideMobileFooter
                ? "min-h-[100dvh] bg-background md:min-h-screen"
                : "min-h-[100dvh] bg-background pb-20 md:min-h-screen md:pb-0"
            }
          >
            <div
              inert={props.practiceOpen || props.busy || !props.ready}
              aria-busy={!props.ready || props.busy ? "true" : "false"}
            >
              <Show when={props.fullScreen && !props.composing}>
                <header class="pointer-events-none fixed inset-x-0 top-[env(safe-area-inset-top,0px)] z-40 flex h-16 items-center justify-between px-4 md:hidden">
                  {menuButton("pointer-events-auto -ms-1.5")}
                  <Show
                    when={!props.signedIn && props.ready && props.canSignIn}
                  >
                    <Button
                      class="pointer-events-auto -me-3 text-base"
                      variant="ghost"
                      disabled={props.busy}
                      onPointerEnter={() => props.onPreloadSignIn?.()}
                      onFocus={() => props.onPreloadSignIn?.()}
                      onClick={() => props.onSignIn()}
                    >
                      Sign in
                    </Button>
                  </Show>
                </header>
              </Show>
              <Show
                when={
                  !props.fullScreen &&
                  !hideMobileHeader() &&
                  !props.composing
                }
              >
                <div class="md:hidden">
                  <AppHeader
                    class="border-b-0 bg-background backdrop-blur-none"
                    forceMobile
                    hideBrand
                    showCreateAction={false}
                    showNotificationsAction={false}
                    showProfileAction={false}
                    showWalletAction={false}
                    showConnectAction={false}
                    mobileLeadingContent={menuButton("-ms-1.5")}
                    mobileTrailingContent={
                      signInInHeader() ? (
                        <Button
                          class="text-base"
                          variant="ghost"
                          disabled={props.busy}
                          onPointerEnter={() => props.onPreloadSignIn?.()}
                          onFocus={() => props.onPreloadSignIn?.()}
                          onClick={() => props.onSignIn()}
                        >
                          Sign in
                        </Button>
                      ) : undefined
                    }
                    mobileCenterContent={
                      <Show
                        when={
                          policy().mobileTitle &&
                          !policy().hideMobileHeader &&
                          !props.walletPage &&
                          props.view !== "songs" &&
                          props.view !== "notifications" &&
                          props.view !== "settings"
                        }
                      >
                        <Type as="span" variant="h4">
                          {policy().mobileTitle}
                        </Type>
                      </Show>
                    }
                  />
                </div>
              </Show>
            </div>
            <div
              id="app-content"
              tabindex={-1}
              class={cn(
                // What a phone's header and bottom bar take from a state of the whole page.
                "[--state-above:var(--shell-above,0rem)] [--state-below:var(--shell-below,0rem)]",
                !props.composing && !props.fullScreen && !policy().hideMobileFooter && "max-md:[--shell-below:5rem]",
                props.fullScreen
                  ? "relative min-h-[100dvh] w-full md:min-h-screen"
                  : hideMobileHeader() || props.composing
                    ? "min-h-[100dvh] w-full md:min-h-screen"
                    : "min-h-[100dvh] w-full pt-[calc(env(safe-area-inset-top)+4rem)] max-md:[--shell-above:calc(env(safe-area-inset-top)_+_4rem)] md:min-h-screen md:pt-0",
              )}
            >
              {props.children}
            </div>
            <div inert={props.practiceOpen}>
              <MobileFooterNav
                forceMobile
                showNotifications
                notificationsUnread={props.notificationsUnread}
                signedIn={props.signedIn}
                accountHandle={memberHandle()}
                userAvatarSrc={props.accountAvatarSrc}
                class={
                  props.composing || policy().hideMobileFooter
                    ? "hidden"
                    : "md:hidden"
                }
                activeItem={mobileActive()}
                labels={{
                  home: "For You",
                  songs: "Your songs",
                  wallet: "Wallet",
                  notifications: "Notifications",
                  profile: "Profile",
                }}
                avatarFallback={memberHandle() ?? "Profile"}
                onHomeClick={() => go("/#/")}
                onSongsClick={() => go("/#/songs")}
                onWalletClick={() => go("/wallet")}
                onNotificationsClick={() => go("/#/notifications")}
                onProfileClick={() => go("/#/account")}
              />
            </div>
          </SidebarContent>
        </div>
        <Toaster class={ONE_LINE_TOASTS} />
      </div>
    </Show>
  );
}
