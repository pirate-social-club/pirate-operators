import type { AppView } from "./routing.ts";
import { resolveApplicationChrome } from "./reference/application-chrome-model.ts";

/** Map fragment/query routes to the reference's route policy, not a new policy. */
export function communityChrome(
  view: AppView,
  pathname: string,
  practiceOpen: boolean,
  communityId: string,
  publicAuthor?: string,
  ownPublicProfile = false,
) {
  if (pathname.startsWith("/operator"))
    return resolveApplicationChrome("/c/current/settings/rewards");
  if (practiceOpen || view === "telegram")
    return resolveApplicationChrome("/posts/current/study");
  if (pathname.startsWith("/verify")) return resolveApplicationChrome(pathname);
  if (pathname === "/wallet") return resolveApplicationChrome("/wallet");
  if (publicAuthor)
    return resolveApplicationChrome(
      "/p/" + publicAuthor,
      ownPublicProfile ? "/p/" + publicAuthor : undefined,
    );
  if (view === "dance-home") {
    return {
      ...resolveApplicationChrome("/"),
      hideMobileHeader: true,
    };
  }
  const path =
    view === "home" || view === "community" || view === "publish"
      ? `/c/${communityId || "current"}`
      : view === "song"
        ? "/posts/current"
        : view === "account"
          ? "/me"
          : view === "settings"
            ? "/settings"
            : view === "songs"
              ? "/songs"
              : view === "notifications"
                ? "/notifications"
                : "/unavailable";
  return resolveApplicationChrome(path);
}
