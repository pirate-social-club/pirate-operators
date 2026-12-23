// Which one state a page shows. Decided here and nowhere else, so two can never
// be stacked. The order is: the community is not open yet, then the page could
// not load, then nobody is signed in, then whatever the page itself has to say.

/** Pages with nothing of their own to show until someone is signed in. */
export type PersonalPage = "wallet" | "profile" | "settings" | "notifications" | "post";

export type PageRoute =
  | PersonalPage
  | "home"
  | "community"
  | "song"
  | "songs"
  | "author"
  | "order"
  | "other";

export interface PageFacts {
  notOpen: boolean;
  community: "loading" | "ready" | "failed";
  route: PageRoute;
  session: "pending" | "ready" | "unavailable";
  signedIn: boolean;
}

export type PageGate =
  | { kind: "not-open" }
  | { kind: "failed"; thing: string }
  | { kind: "loading" }
  | { kind: "signed-out"; page: PersonalPage }
  | { kind: "page" };

/** What did not load, as it completes "Couldn’t load …". */
const THINGS: Record<PageRoute, string> = {
  home: "the feed",
  community: "songs",
  song: "this song",
  songs: "your songs",
  author: "this profile",
  order: "this order",
  other: "this page",
  wallet: "your wallet",
  profile: "your profile",
  settings: "your settings",
  notifications: "notifications",
  post: "this page",
};

const personal = (route: PageRoute): route is PersonalPage =>
  route === "wallet" || route === "profile" || route === "settings" ||
  route === "notifications" || route === "post";

/** These show nothing useful until the community has answered. */
const NEEDS_COMMUNITY = new Set<PageRoute>(["profile", "settings", "author", "order"]);

export function pageGate(facts: PageFacts): PageGate {
  const { route } = facts;
  if (facts.notOpen) return { kind: "not-open" };
  // The wallet belongs to the member and works without the community.
  if (facts.community === "failed" && route !== "wallet")
    return { kind: "failed", thing: THINGS[route] };
  if (personal(route)) {
    if (facts.session === "pending") return { kind: "loading" };
    // Until the community answers it may still prove not to be open, so
    // nothing asks anyone to sign in.
    if (!facts.signedIn && facts.community === "loading") return { kind: "loading" };
    if (facts.session === "unavailable") return { kind: "failed", thing: THINGS[route] };
    if (!facts.signedIn) return { kind: "signed-out", page: route };
  }
  // Whether anyone is signed in is not known, so this is no signed-out page.
  if (route === "songs" && facts.session === "unavailable" && !facts.signedIn)
    return { kind: "failed", thing: THINGS[route] };
  if (route === "order" && facts.session === "pending") return { kind: "loading" };
  if (facts.community === "loading" && NEEDS_COMMUNITY.has(route)) return { kind: "loading" };
  return { kind: "page" };
}
