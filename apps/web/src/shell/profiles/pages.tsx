import { fallbackUserName } from "../fallback-name.ts";
import { fragmentNavigationHref } from "../routing.ts";
import { songArtworkSrc } from "../song-artwork.ts";
import { CommunityAccountSettings, openEditorNext } from "./settings.tsx";
export { CommunityAccountSettings } from "./settings.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
} from "solid-js";
import { isServer, type JSX } from "@solidjs/web";
import type { PublicProfile } from "../../../../../packages/community-profile/contracts.ts";
import {
  Button,
  MobilePageHeader,
  Skeleton,
  toast,
  Type,
  buttonVariants,
} from "../../design-system.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import { shareCommunityLink } from "../reference/community-more-menu.tsx";
import {
  ProfileLayout,
  type ProfileMoreAction,
} from "../reference/profile-layout.tsx";
import {
  ProfileActivity,
  type ProfileActivityDependencies,
} from "../reference/profile-activity.tsx";
import { publicPlaybackAccess } from "../playback-access.ts";
import { ProfileRequestError, type ProfileClient } from "./client.ts";
import type { CommunitySessionView } from "../../api-contract.ts";
import { ProfileModeration } from "./moderation.tsx";
import type { CommunityProfileIntegration } from "./integration.ts";

export interface ProfileSettingsServices {
  /** Render only real owner services. No central deletion/Telegram fallback. */
  privateHistory?: () => Promise<void>;
  publicResults?: () => JSX.Element;
  recordings?: () => JSX.Element;
  telegram?: () => JSX.Element;
}
export interface CommunityAccountProps {
  integration: CommunityProfileIntegration;
  navigate: (href: string) => void;
  signIn: () => Promise<void>;
  logout: () => Promise<void>;
  canSignIn: boolean;
  /** Existing authenticated session can log out while profile/config reads fail. */
  canSignOut?: boolean;
  /** Claim handle: shown on your own profile until a .pirate handle settles. */
  canGetHandle?: boolean;
  getHandle?: () => void;
  /** The community's learning policy documents for the settings page. */
  learningPolicy?: {
    termsUrl: string;
    privacyUrl: string;
  };
  session?: Pick<
    CommunitySessionView,
    "authenticated" | "authorId" | "mossAddress" | "csrf"
  > | null;
  /** Invalidate the public profile and the feed's author projections. */
  onProfileSaved?: () => void;
  services?: ProfileSettingsServices;
}
const publicHref = (id: string) => `/#profile-${encodeURIComponent(id)}`;
export function publicProfileShareUrl(
  authorId: string,
  servingOrigin?: string,
): string {
  const href = publicHref(authorId);
  if (!servingOrigin || servingOrigin === "null") return href;
  return new URL(href, servingOrigin).toString();
}
export const publicProfileAuthor = (hash: string): string | undefined =>
  /^#profile-(0x[0-9a-f]{64})$/.exec(hash)?.[1];

function activityDependencies(
  client: ProfileClient,
  profile: PublicProfile,
  invalidate: () => void,
): ProfileActivityDependencies {
  return {
    loadPage: async ({ profileId, cursor, signal }) => {
      if (profileId !== profile.authorId)
        throw new Error("profile_authority_changed");
      let page: Awaited<ReturnType<ProfileClient["activity"]>>;
      try {
        page = await client.activity(profileId, cursor, signal);
      } catch (error) {
        if (
          !signal.aborted &&
          error instanceof ProfileRequestError &&
          ["profile_activity_changed", "profile_cursor_expired"].includes(
            error.code,
          )
        )
          invalidate();
        throw error;
      }
      return {
        next_cursor: page.nextCursor,
        items: page.items.map((song) => ({
          kind: "post" as const,
          activity_id: song.manifest.postId,
          community_id: profile.communityId,
          href: song.postUrl,
          post: {
            id: song.manifest.postId,
            kind: "song" as const,
            title: song.manifest.title,
            mediaTitle: song.manifest.title,
            mediaSrc: songArtworkSrc(song),
            body: "",
            technicalAuthorId: song.manifest.authorId,
            authorHandle: page.profile.displayName ?? fallbackUserName(page.profile.authorId),
            authorAvatarSrc: page.profile.avatarRef ?? undefined,
            authorHref: publicHref(profileId),
            readPlayback: async () => publicPlaybackAccess(song.audioUrl),
          },
        })),
      };
    },
  };
}
/** Layout/activity are the existing c7 copies, with real producer dependencies. */
export function CommunityProfilePage(
  props: CommunityAccountProps & {
    authorId?: string;
    communityId: string;
    authorityKey: string;
  },
) {
  const [publicState, setPublicState] = createSignal<
    | { kind: "loading" }
    | { kind: "unavailable"; gone?: boolean }
    | { kind: "ready"; profile: PublicProfile }
  >({ kind: "loading" });
  const [retry, setRetry] = createSignal(0);
  const [activityEpoch, setActivityEpoch] = createSignal(0);
  const targetKey = () =>
    `${props.communityId}:${props.authorId ?? "owner"}:${props.authorityKey}`;
  const [publicKey, setPublicKey] = createSignal("");
  let request: AbortController | undefined,
    generation = 0;
  createEffect(
    () =>
      [
        props.authorId,
        props.communityId,
        props.authorityKey,
        props.integration.client(),
        retry(),
      ] as const,
    ([id, , , client]) => {
      const current = ++generation;
      setPublicKey(targetKey());
      request?.abort();
      request = undefined;
      setPublicState({ kind: "loading" });
      if (isServer || !id || !client) return;
      const abort = new AbortController();
      request = abort;
      void client.public(id, abort.signal).then(
        (profile) => {
          if (!abort.signal.aborted && current === generation)
            setPublicState({ kind: "ready", profile });
        },
        (error: unknown) => {
          if (!abort.signal.aborted && current === generation)
            setPublicState({
              kind: "unavailable",
              // A 404 is a profile that is not there; anything else is a fault.
              gone: error instanceof ProfileRequestError && error.status === 404,
            });
        },
      );
    },
  );
  onCleanup(() => {
    generation++;
    request?.abort();
  });
  const view = () =>
    props.authorId
      ? publicKey() === targetKey()
        ? publicState()
        : { kind: "loading" as const }
      : props.integration.state().view;
  const profile = () => {
    const current = view();
    return current.kind === "ready"
      ? "profile" in current
        ? current.profile
        : current.owner.profile
      : undefined;
  };
  const dependencies = createMemo(() => {
    activityEpoch();
    const value = profile(),
      client = props.integration.client();
    return value && client
      ? activityDependencies(client, value, () =>
          setActivityEpoch((epoch) => epoch + 1),
        )
      : undefined;
  });
  const gone = () => {
    const current = view();
    return current.kind === "unavailable" && "gone" in current && current.gone === true;
  };
  const owns = () => {
    const state = props.integration.state();
    return (
      state.view.kind === "ready" &&
      state.view.owner.profile.authorId === profile()?.authorId
    );
  };
  const canEdit = () => {
    const current = props.integration.state().view;
    return owns() && current.kind === "ready" && current.owner.capabilities.metadata;
  };
  const moderation = createMemo(() => {
    const session = props.session;
    const member = profile();
    const view = props.integration.state().view;
    const client = props.integration.client();
    if (
      !props.authorId ||
      !member ||
      !client ||
      !props.onProfileSaved ||
      session?.authenticated !== true ||
      !session.csrf ||
      view.kind !== "ready" ||
      view.owner.profile.authorId !== session.authorId ||
      session.authorId === member.authorId
    )
      return;
    return { session, member, client, refresh: props.onProfileSaved };
  });
  return (
    <Show
      when={profile()}
      fallback={
        <Show
          when={view().kind !== "anonymous"}
          fallback={<CommunityAccountSettings {...props} profile />}
        >
          <main
            class="mx-auto flex w-full max-w-[640px] flex-col gap-4 px-5 py-8"
            data-persona-profile-state={view().kind}
          >
            <Show when={props.authorId}>
              <MobilePageHeader
                class="md:hidden"
                density="compact"
                title="Profile"
                onBackClick={() => props.navigate("/#/community")}
              />
            </Show>
            <Show
              when={view().kind === "unavailable"}
              fallback={
                <>
                  {/* The heading stays while loading; the rows below announce it. */}
                  <h1 class="sr-only">Loading profile</h1>
                  <ListSkeleton label="Loading profile" rows={5} class="pt-10">
                    <div aria-hidden="true" class="flex flex-col gap-3 pb-2">
                      <Skeleton class="size-20 rounded-full" />
                      <Skeleton class="h-5 w-1/2" />
                      <Skeleton class="h-3 w-1/3" />
                    </div>
                  </ListSkeleton>
                </>
              }
            >
              <Show
                when={!gone()}
                fallback={
                  <ErrorState
                    page
                    tone="calm"
                    headingLevel="h1"
                    title="This profile is unavailable"
                  />
                }
              >
                <ErrorState
                  title="Couldn’t load this profile"
                  tone="retryable"
                  error
                  headingLevel="h1"
                  primaryAction={{
                    label: "Try again",
                    onClick: () =>
                      props.authorId
                        ? setRetry((value) => value + 1)
                        : void props.integration.controller()?.load(),
                  }}
                />
              </Show>
            </Show>
            <Show when={!props.authorId && props.canSignOut}>
              <a
                class={buttonVariants({
                  variant: "outline",
                  class: "w-full rounded-lg bg-transparent",
                })}
                href={fragmentNavigationHref(
                  "/#/settings",
                  typeof location === "undefined"
                    ? undefined
                    : new URL(location.href),
                )}
              >
                Settings
              </a>
            </Show>
          </main>
        </Show>
      }
    >
      {(value) => {
        const profileShareUrl = () =>
          publicProfileShareUrl(
            value().authorId,
            typeof location === "undefined" ? undefined : location.origin,
          );
        const moreActions = (): ProfileMoreAction[] => [
          {
            id: "share",
            label: "Share",
            run: () => {
              void shareCommunityLink(
                profileShareUrl(),
                value().displayName ?? fallbackUserName(value().authorId),
              );
            },
          },
          ...(owns()
            ? [
                {
                  id: "settings" as const,
                  label: "Settings",
                  run: () => props.navigate("/#/settings"),
                },
                ...(props.canSignOut !== false
                  ? [
                      {
                        id: "sign-out" as const,
                        label: "Sign out",
                        run: () => {
                          void props.logout().catch(() => {
                            toast.error("That didn’t work. Try again.");
                          });
                        },
                      },
                    ]
                  : []),
              ]
            : []),
        ];
        return (
          <main
            class="mx-auto w-full max-w-[65.5rem] pb-24 md:pb-12"
            data-persona-profile-state="success"
          >
            <ProfileLayout
              name={value().displayName ?? fallbackUserName(value().authorId)}
              avatarRef={value().avatarRef}
              coverRef={value().coverRef}
              bio={value().bio}
              servingOrigin={
                typeof location === "undefined" ? undefined : location.origin
              }
              onBack={
                props.authorId ? () => props.navigate("/#/community") : undefined
              }
              moreActions={moreActions()}
              settingsControl={
                <Show
                  when={owns()}
                  fallback={
                    <Show when={moderation()} keyed>
                      {(target) => <ProfileModeration {...target} />}
                    </Show>
                  }
                >
                  <Show when={props.canGetHandle}>
                    <Button
                      class="w-full rounded-lg"
                      onClick={() => props.getHandle?.()}
                    >
                      Claim handle
                    </Button>
                  </Show>
                  <a
                    class={buttonVariants({
                      variant: "outline",
                      class: "w-full rounded-lg bg-transparent",
                    })}
                    href={fragmentNavigationHref(
                      "/#/settings",
                      typeof location === "undefined"
                        ? undefined
                        : new URL(location.href),
                    )}
                    onClick={() => {
                      if (canEdit()) openEditorNext();
                    }}
                  >
                    {canEdit() ? "Edit" : "Settings"}
                  </a>
                </Show>
              }
            >
              <Show when={dependencies()} keyed>
                {(source) => (
                  <ProfileActivity
                    profileId={value().authorId}
                    dependencies={source}
                  />
                )}
              </Show>
            </ProfileLayout>
          </main>
        );
      }}
    </Show>
  );
}

export { ProfileAuthorProvider } from "./authors.tsx";
