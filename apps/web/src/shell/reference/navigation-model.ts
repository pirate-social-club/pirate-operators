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

const paths = new Map<string, string>(Object.entries(navigationPaths));
export const notificationsNavigation = {
  id: "notifications",
  label: "Notifications",
  href: navigationPaths.notifications,
  iconKind: "notifications",
} as const;

export function navigationPath(id: string): string | undefined {
  return paths.get(id);
}

/** The public page for a profile: its handle when it has one, else its id. */
export function profilePath(profile: {
  readonly personaId: string;
  readonly publicHandle?: string | null;
}): string {
  const handle = profile.publicHandle?.trim();
  return handle
    ? `/u/${encodeURIComponent(handle)}`
    : `/p/${encodeURIComponent(profile.personaId)}`;
}

export type ProfileSwitch =
  | { readonly kind: "none" }
  | { readonly kind: "toggle"; readonly personaId: string }
  | { readonly kind: "open" };

/**
 * What a double tap on the profile tab does: nothing with one profile, a
 * direct toggle with two, and the profile sheet with three or more.
 */
export function profileSwitch(
  personaIds: readonly string[],
  selectedPersonaId: string | undefined,
): ProfileSwitch {
  if (personaIds.length < 2) return { kind: "none" };
  if (personaIds.length > 2) return { kind: "open" };
  // With no explicit selection the first profile is the one in use.
  const current =
    selectedPersonaId !== undefined && personaIds.includes(selectedPersonaId)
      ? selectedPersonaId
      : personaIds[0];
  const other =
    personaIds.find((personaId) => personaId !== current) ?? personaIds[0]!;
  return { kind: "toggle", personaId: other };
}

export const primaryNavigation = [
  { id: "home", label: "For You", href: navigationPaths.home },
  { id: "songs", label: "Your Songs", href: navigationPaths.songs },
  { id: "wallet", label: "Wallet", href: navigationPaths.wallet },
  {
    id: "notifications",
    label: "Notifications",
    href: navigationPaths.notifications,
  },
  { id: "profile", label: "Profile", href: navigationPaths.profile },
] as const;

export function primaryNavigationLabel(
  id: (typeof primaryNavigation)[number]["id"],
) {
  return primaryNavigation.find((item) => item.id === id)!.label;
}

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

export const platformNavigationScope: ApplicationNavigationScope = {
  kind: "platform",
};

export function navigationHomePath(scope: ApplicationNavigationScope): string {
  return scope.kind === "community"
    ? (scope.community.href ?? "/")
    : navigationPaths.home;
}

export function scopedPrimaryNavigation(scope: ApplicationNavigationScope) {
  return primaryNavigation
    .filter(() => true)
    .map((item) => ({
      ...item,
      href: item.id === "home" ? navigationHomePath(scope) : item.href,
    }));
}
