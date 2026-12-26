import { lazy, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { loadOnce } from "../../live/load-once.ts";
import { DeferredFeatureBoundary } from "../../ui/deferred-feature-boundary.tsx";
import type { ShellIntegrations } from "../interfaces.ts";
import { publicProfileAuthor } from "../routing.ts";
import { ProfileAuthorProvider } from "./authors.tsx";
import type { CommunityAccountProps } from "./pages.tsx";
import type { OwnerVideosConfig } from "./profile-pages.tsx";

export const loadProfilePages = loadOnce(() => import("./profile-pages.tsx"));
const LazyProfilePagesMount = lazy(loadProfilePages, {
  export: "ProfilePagesMount",
});

/** Actual App route boundary. Keeps ProfileAuthorProvider direct for Home while
 * lazy-loading Profile, Settings, editor, moderation, and settings panels. */
export function MountedCommunityProfiles(
  props: CommunityAccountProps & {
    view: string;
    hash: string;
    communityId: string;
    authorityKey: string;
    authorIds: readonly string[];
    privateDance?: () => JSX.Element;
    ownerVideos?: OwnerVideosConfig;
    blockedAccountsKey?: string;
    children: (authors: ShellIntegrations["postAuthors"]) => JSX.Element;
  },
) {
  const publicAuthor = () => publicProfileAuthor(props.hash);
  return (
    <ProfileAuthorProvider
      client={props.integration.client()}
      communityId={props.communityId}
      authorityKey={props.authorityKey}
      authorIds={props.authorIds}
    >
      {(authors) => (
        <Show
          when={
            props.view === "account" ||
            props.view === "settings" ||
            publicAuthor()
          }
          fallback={props.children(authors)}
        >
          <DeferredFeatureBoundary
            feature={props.view === "settings" ? "Settings" : "Profile"}
            asMain
            exitLabel="Go home"
            onExit={() => props.navigate("/#/")}
          >
            <LazyProfilePagesMount {...props} authorId={publicAuthor()} />
          </DeferredFeatureBoundary>
        </Show>
      )}
    </ProfileAuthorProvider>
  );
}
