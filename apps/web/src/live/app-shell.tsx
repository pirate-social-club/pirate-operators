import { Show, createEffect, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import {
  AppHeader,
  Button,
  IconButton,
  IconList,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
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
import { MobileFooterNav } from "../shell/reference/mobile-footer-nav.tsx";
import { communityChrome } from "../shell/chrome-adapter.ts";
import { NavigationDrawer } from "../shell/reference/navigation-drawer.tsx";
import { fragmentNavigationHref, type AppView } from "../shell/routing.ts";

/** Assembly of the actual AppSidebar/AppHeader/MobileFooterNav components.
 * Layout and drawer lifecycle: c7cb8783 ApplicationChrome (media-shell.tsx).
 * Session, destinations and capability inputs are the decentralized adapter.
 */
export function CommunityAppShell(props: {
  name: string;
  communityId: string;
  publicProfileAuthor?: string;
  ownPublicProfile?: boolean;
  view: AppView;
  immersiveFeed?: boolean;
  walletPage: boolean;
  rewards: boolean;
  practiceOpen: boolean;
  signedIn: boolean;
  ready: boolean;
  busy: boolean;
  canSignIn: boolean;
  accountHandle?: string | null;
  accountAvatarSrc?: string | null;
  accountSeed?: string;
  communities?: readonly NavigationCommunity[];
  onHomeSelect?: () => void;
  onPrepareSignIn?: () => void;
  onSignIn: () => void;
  composing?: boolean;
  children: JSX.Element;
}) {
  const [menuOpen, setMenuOpen] = createSignal(false, { ownedWrite: true });
  let menuTrigger: HTMLButtonElement | undefined;
  let pendingNavigation: string | undefined;
  const navigate = (href: string) =>
    location.assign(fragmentNavigationHref(href, new URL(location.href)));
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
  // ApplicationChrome highlights Home for the community's own home route.
  // All other routes keep the exact copied policy (including no active song tab).
  const active = () =>
    !props.walletPage &&
    (props.view === "home" || props.view === "dance-home" || props.view === "publish")
      ? "home"
      : policy().activeItemId;
  const mobileActive = () =>
    !props.walletPage &&
    (props.view === "home" || props.view === "dance-home" || props.view === "publish")
      ? ("home" as const)
      : policy().mobileActiveItem;
  const desktop = createMediaQuery("(min-width: 768px)");
  createEffect(active, (_, previous) => {
    if (previous !== undefined) setMenuOpen(false);
  });
  createEffect(desktop, (wide, previous) => {
    if (wide && previous === false) setMenuOpen(false);
  });
  const memberHandle = () =>
    props.signedIn
      ? (safeAccountHandle(props.accountHandle) ??
        safeAccountHandle(props.accountSeed))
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
            },
          ]
        : [];
  const items = (): SidebarItem[] => [
    { id: "home", label: "For You", href: "/#/", iconKind: "home" },
    { id: "songs", label: "Your Songs", href: "/#/songs", iconKind: "songs" },
    { id: "wallet", label: "Wallet", href: "/wallet", iconKind: "wallet" },
    {
      id: "notifications",
      label: "Notifications",
      href: "/#/notifications",
      iconKind: "notifications",
    },
    {
      id: "profile",
      label: "Profile",
      href: "/#/account",
      iconKind: "profile",
    },
  ];
  const navigateItem = (id: string) => {
    if (id === "home") props.onHomeSelect?.();
    const href = items().find((item) => item.id === id)?.href;
    if (href) go(href);
  };
  const sidebar = (mobile: boolean) => (
    <AppSidebar
      class={
        mobile ? "h-full w-full border-0" : "sticky top-0 hidden h-dvh md:flex"
      }
      ariaLabel={props.name || "Navigation"}
      activeItemId={active()}
      primaryItems={items()}
      onHomeClick={() => {
        props.onHomeSelect?.();
        go("/#/");
      }}
      onNavigate={navigateItem}
      onNavigateCommunity={go}
      communityState={{ kind: "hidden" }}
      communities={knownCommunities()}
      currentPath={props.view === "community" ? "/#/community" : undefined}
      navigationScope={{
        kind: "community",
        community: {
          communityId: props.communityId,
          displayName: props.name,
          href: "/#/community",
        },
      }}
      signInAction={
        !props.signedIn && props.ready && props.canSignIn
          ? {
              onClick: props.onSignIn,
              prepare: () => props.onPrepareSignIn?.(),
              preload: () => props.onPrepareSignIn?.(),
              disabled: props.busy,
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
    <Show when={policy().mode !== "bare"} fallback={props.children}>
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
          <Sheet open={menuOpen()} onOpenChange={setMenuOpen}>
            <SheetContent
              side="left"
              onCloseAutoFocus={afterMenuClose}
              class="flex h-dvh w-80 max-w-[85vw] flex-col gap-0 bg-sidebar p-0 text-sidebar-foreground md:hidden"
              aria-label="Navigation"
            >
              <SheetHeader class="sr-only">
                <SheetTitle>Navigation</SheetTitle>
              </SheetHeader>
              <NavigationDrawer
                state={{ kind: "hidden" }}
                communities={knownCommunities()}
                scope={{
                  kind: "community",
                  community: {
                    communityId: props.communityId,
                    displayName: props.name,
                    href: "/#/community",
                  },
                }}
                currentPath={props.view === "community" ? "/#/community" : undefined}
                onNavigate={go}
                onRetry={() => {}}
              />
            </SheetContent>
          </Sheet>
          <SidebarContent
            class={
              props.composing ||
              props.immersiveFeed ||
              props.view === "dance-home" ||
              policy().hideMobileFooter
                ? "min-h-[100dvh] bg-background md:min-h-screen"
                : "min-h-[100dvh] bg-background pb-20 md:min-h-screen md:pb-0"
            }
          >
            <div
              inert={props.practiceOpen || props.busy || !props.ready}
              aria-busy={!props.ready || props.busy ? "true" : "false"}
            >
              <Show when={props.immersiveFeed && !props.composing}>
                <header class="pointer-events-none fixed inset-x-0 top-[env(safe-area-inset-top,0px)] z-40 flex h-16 items-center justify-between px-4 md:hidden">
                  <IconButton
                    ref={(element: HTMLButtonElement) => {
                      menuTrigger = element;
                    }}
                    aria-label="Open navigation"
                    aria-expanded={menuOpen() ? "true" : "false"}
                    aria-haspopup="dialog"
                    onClick={() => setMenuOpen(true)}
                    variant="ghost"
                    class="pointer-events-auto -ms-1.5 text-primary-foreground hover:bg-background/20"
                  >
                    <IconList class="size-6" />
                  </IconButton>
                  <Show when={!props.signedIn && props.ready && props.canSignIn}>
                    <button
                      type="button"
                      disabled={props.busy}
                      class="pointer-events-auto cursor-pointer rounded-lg px-2 py-2 text-base font-semibold leading-6 text-primary-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
                      onClick={props.onSignIn}
                    >
                      Sign in
                    </button>
                  </Show>
                </header>
              </Show>
              <Show when={!props.immersiveFeed && !policy().hideMobileHeader && !props.composing}>
                <div class="md:hidden">
                  <AppHeader
                    forceMobile
                    hideBrand
                    showCreateAction={false}
                    showNotificationsAction={false}
                    showProfileAction={false}
                    showWalletAction={false}
                    showConnectAction={false}
                    mobileLeadingContent={
                      <IconButton
                        ref={(element: HTMLButtonElement) => {
                          menuTrigger = element;
                        }}
                        aria-label="Open navigation"
                        aria-expanded={menuOpen() ? "true" : "false"}
                        aria-haspopup="dialog"
                        onClick={() => setMenuOpen(true)}
                        variant="ghost"
                        class="-ms-1.5"
                      >
                        <IconList class="size-6" />
                      </IconButton>
                    }
                    mobileCenterContent={
                      <Show
                        when={
                          policy().mobileTitle &&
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
              class={
                props.immersiveFeed || policy().hideMobileHeader || props.composing
                  ? "min-h-[100dvh] w-full md:min-h-screen"
                  : "min-h-[100dvh] w-full pt-[calc(env(safe-area-inset-top)+4rem)] md:min-h-screen md:pt-0"
              }
            >
              {props.children}
            </div>
            <div inert={props.practiceOpen}>
              <MobileFooterNav
                forceMobile
                showWallet
                showNotifications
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
                  songs: "Your Songs",
                  wallet: "Wallet",
                  notifications: "Notifications",
                  profile: "Profile",
                }}
                avatarFallback={memberHandle() ?? "Profile"}
                onHomeClick={() => {
                  props.onHomeSelect?.();
                  go("/#/");
                }}
                onSongsClick={() => go("/#/songs")}
                onWalletClick={() => go("/wallet")}
                onNotificationsClick={() => go("/#/notifications")}
                onProfileClick={() => go("/#/account")}
              />
            </div>
          </SidebarContent>
        </div>
        <Toaster />
      </div>
    </Show>
  );
}
