// Independently owned packages/solid-ui/src/patterns/navigation/mobile-footer-nav/mobile-footer-nav.tsx @ c7cb87835a1858a1955c820b03d566365e6d42db
// Updated for Paper's five tabs (For You, Your songs, Wallet, Notifications, Profile) and handle/person profile icon policy.
import type { JSX } from "@solidjs/web";
import { For, Show, dynamicComponent } from "solid-js";

import {
  Avatar,
  IconBell,
  IconDotsThree,
  IconHouse,
  IconPlaylist,
  IconWallet,
  cn,
} from "../../design-system.ts";
import {
  IconPerson,
  handleInitial,
  safeAccountHandle,
} from "./profile-avatar.tsx";

export type FooterNavItemId =
  | "home"
  | "songs"
  | "wallet"
  | "notifications"
  | "profile"
  | "none";
type FooterIcon = (props: { class?: string; filled?: boolean }) => JSX.Element;

export interface MobileFooterNavLabels {
  home?: string;
  songs?: string;
  songsAriaLabel?: string;
  wallet?: string;
  walletAriaLabel?: string;
  notifications?: string;
  notificationsAriaLabel?: string;
  primaryNavAriaLabel?: string;
  profile?: string;
  profileAriaLabel?: string;
  profileMenuAriaLabel?: string;
}

export interface MobileFooterNavIcons {
  home?: FooterIcon;
  songs?: FooterIcon;
  wallet?: FooterIcon;
  notifications?: FooterIcon;
}

export interface MobileFooterNavProps {
  /** Omit an unavailable song destination without leaving an empty slot. */
  showSongs?: boolean;
  /** The community host cannot expose an unavailable wallet destination. */
  showWallet?: boolean;
  /** Show the Notifications (bell) tab between Wallet and Profile. Defaults to true. */
  showNotifications?: boolean;
  /** Render the small unread dot on the Notifications bell when unread items exist. */
  notificationsUnread?: boolean;
  activeItem?: FooterNavItemId;
  signedIn?: boolean;
  accountHandle?: string | null;
  avatarFallback?: string;
  class?: string;
  icons?: MobileFooterNavIcons;
  labels?: MobileFooterNavLabels;
  onHomeClick?: () => void;
  onSongsClick?: () => void;
  onWalletClick?: () => void;
  onNotificationsClick?: () => void;
  onProfileClick?: () => void;
  onProfileMenuClick?: () => void;
  /**
   * Render at any width instead of only below md. The nav is display:none on a
   * wide viewport, which makes it untestable and unpreviewable there; the same
   * escape exists on AppHeader and OperationPersonaControl.
   */
  forceMobile?: boolean;
  onTapHaptic?: () => void;
  userAvatarSeed?: string | null;
  userAvatarSrc?: string | null;
}

/** Callback-driven bottom navigation matching Paper's five tabs. CSS owns the mobile breakpoint. */
export function MobileFooterNav(props: MobileFooterNavProps) {
  const labels = () => props.labels ?? {};
  const icons = () => props.icons ?? {};
  const home = () => labels().home ?? "For You";
  const songs = () => labels().songs ?? "Your songs";
  const wallet = () => labels().wallet ?? "Wallet";
  const notifications = () => labels().notifications ?? "Notifications";
  const profile = () => labels().profile ?? "Profile";
  const active = () => props.activeItem ?? "home";
  const handleTap = (action?: () => void) => {
    if (!action) return;
    props.onTapHaptic?.();
    action();
  };

  const leadingItems = () => {
    const list: {
      id: "home" | "songs";
      icon: FooterIcon;
      label: string;
      onClick?: () => void;
      ariaLabel: string;
      unread?: boolean;
    }[] = [
      {
        id: "home",
        icon: icons().home ?? IconHouse,
        label: home(),
        onClick: props.onHomeClick,
        ariaLabel: home(),
      },
    ];
    if (props.showSongs !== false) {
      list.push({
        id: "songs",
        icon: icons().songs ?? IconPlaylist,
        label: songs(),
        onClick: props.onSongsClick,
        ariaLabel: labels().songsAriaLabel ?? songs(),
      });
    }
    return list;
  };

  const trailingItems = () => {
    const list: {
      id: "wallet" | "notifications";
      icon: FooterIcon;
      label: string;
      onClick?: () => void;
      ariaLabel: string;
      unread?: boolean;
    }[] = [];
    if (props.showWallet !== false) {
      list.push({
        id: "wallet",
        icon: icons().wallet ?? IconWallet,
        label: wallet(),
        onClick: props.onWalletClick,
        ariaLabel: labels().walletAriaLabel ?? wallet(),
      });
    }
    if (props.showNotifications !== false) {
      list.push({
        id: "notifications",
        icon: icons().notifications ?? IconBell,
        label: notifications(),
        onClick: props.onNotificationsClick,
        ariaLabel: labels().notificationsAriaLabel ?? notifications(),
        unread: props.notificationsUnread,
      });
    }
    return list;
  };

  const tabCount = () => leadingItems().length + trailingItems().length + 1;
  const gridColsClass = () => {
    const count = tabCount();
    if (count >= 5) return "grid-cols-5";
    if (count === 4) return "grid-cols-4";
    if (count === 3) return "grid-cols-3";
    return "grid-cols-2";
  };

  const profileInitial = () =>
    props.signedIn
      ? handleInitial(props.accountHandle ?? props.userAvatarSeed)
      : undefined;
  const showAvatar = () =>
    Boolean(props.signedIn && (props.userAvatarSrc || profileInitial()));

  return (
    <nav
      aria-label={labels().primaryNavAriaLabel ?? "Primary navigation"}
      class={cn(
        "fixed inset-x-0 bottom-0 z-40 border-t border-border-soft bg-background/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md",
        !props.forceMobile && "md:hidden",
        props.class,
      )}
    >
      <div
        class={cn("grid h-[var(--header-height)] items-center px-3", gridColsClass())}
      >
        <For each={[...leadingItems(), ...trailingItems()]}>
          {(item) => {
            const Icon = dynamicComponent(() => item.icon);
            return (
              <button
                aria-current={active() === item.id ? "page" : undefined}
                aria-label={item.ariaLabel}
                class={cn(
                  "relative flex h-full w-full cursor-pointer items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active() === item.id
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => handleTap(item.onClick)}
                type="button"
              >
                <span class="relative inline-flex items-center justify-center">
                  <Icon class="size-6" filled={active() === item.id} />
                  <Show when={item.unread}>
                    <span
                      aria-hidden="true"
                      class="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary"
                    />
                  </Show>
                </span>
                <span class="sr-only">{item.label}</span>
              </button>
            );
          }}
        </For>
        <div class="flex h-full min-w-0 items-center">
          <button
            aria-current={active() === "profile" ? "page" : undefined}
            aria-label={labels().profileAriaLabel ?? profile()}
            class={cn(
              "relative flex h-full w-full cursor-pointer items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active() === "profile"
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => handleTap(props.onProfileClick)}
            type="button"
          >
            <Show
              when={showAvatar()}
              fallback={
                <IconPerson class="size-6" filled={active() === "profile"} />
              }
            >
              <Avatar
                class={cn(
                  "size-7 bg-surface-skeleton text-sm",
                  active() === "profile" &&
                    "ring-2 ring-foreground ring-offset-2 ring-offset-background",
                )}
                fallback={
                  safeAccountHandle(props.accountHandle) ??
                  props.avatarFallback ??
                  profile()
                }
                fallbackSeed={profileInitial()}
                size="sm"
                src={props.userAvatarSrc ?? undefined}
              />
            </Show>
            <span class="sr-only">{profile()}</span>
          </button>
          <Show when={props.onProfileMenuClick}>
            <button
              type="button"
              aria-label={labels().profileMenuAriaLabel ?? "Profile menu"}
              aria-haspopup="dialog"
              class="flex h-full min-w-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => handleTap(props.onProfileMenuClick)}
            >
              <IconDotsThree class="size-5" />
            </button>
          </Show>
        </div>
      </div>
    </nav>
  );
}
