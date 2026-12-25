// Independently owned source copy. src/features/shell/navigation-model.ts @ c7cb87835a1858a1955c820b03d566365e6d42db
// Adapter differences: docs/archive/lanes/v1/v1-shell-owner-correction-20261111.md.
// The host capability adapter filters these pure destinations; no API import.

/** One destination map for desktop, the mobile drawer and the available mobile tabs. */
export const navigationPaths = {
  home: "/",
  songs: "/songs",
  wallet: "/wallet",
  profile: "/me",
  notifications: "/activity",
} as const;

export const notificationsNavigation = {
  id: "notifications",
  label: "Notifications",
  href: navigationPaths.notifications,
  iconKind: "notifications",
} as const;

export const primaryNavigation = [
  { id: "home", label: "For You", href: navigationPaths.home },
  { id: "songs", label: "Your songs", href: navigationPaths.songs },
  { id: "wallet", label: "Wallet", href: navigationPaths.wallet },
  {
    id: "notifications",
    label: "Notifications",
    href: navigationPaths.notifications,
  },
  { id: "profile", label: "Profile", href: navigationPaths.profile },
] as const;

export interface NavigationCommunity {
  readonly communityId: string;
  readonly displayName: string;
  readonly href: string | null;
  /** The community's chosen avatar; initials are generated without one. */
  readonly avatarSrc?: string | null;
}

/** Host scope is supplied by verified application context, never a route guess. */
export type ApplicationNavigationScope =
  | { readonly kind: "platform" }
  | {
      readonly kind: "community";
      readonly community: NavigationCommunity;
      /** Present only after current-community moderation access resolves. */
      readonly moderationHref?: string;
    };
