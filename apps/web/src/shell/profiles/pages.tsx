import { publicService } from "../../live/member-service.ts";
import { createMemberPicture } from "../../live/member-picture.ts";
import { fallbackUserName } from "../fallback-name.ts";
import { fragmentNavigationHref } from "../routing.ts";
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
import { CouldNotLoad } from "../../ui/page-states.tsx";
import { ListSkeleton } from "../../ui/list-skeleton.tsx";
import { shareCommunityLink } from "../reference/community-more-menu.tsx";
import {
  ProfileLayout,
  type ProfileMoreAction,
} from "../reference/profile-layout.tsx";
import {
  ProfileActivity,
  type ProfileActivityDependencies,
  type ProfileActivityItem,
} from "../reference/profile-activity.tsx";
import { memberSongArtworkSrc, publicPlaybackAccess } from "../playback-access.ts";
import { PostedVideo } from "../../media/posted-video.tsx";
import { ProfileRequestError, type ProfileClient } from "./client.ts";
import { LeaderboardLink } from "../leaderboard/leaderboard-link.tsx";
import { newestFirst } from "./newest-first.ts";
import type { CommunitySessionView } from "../../api-contract.ts";
import { ProfileModeration } from "./moderation.tsx";
import type { CommunityProfileIntegration } from "./integration.ts";
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted } from "../../live/account-restricted.ts";
import { wordsAttrs } from "../../live-status-locale.ts";

export interface ProfileSettingsServices {
  /** Render only real owner services. No central deletion/Telegram fallback. */
  privateHistory?: () => Promise<void>;
  publicResults?: () => JSX.Element;
  recordings?: () => JSX.Element;
  telegram?: () => JSX.Element;
  /** For the community's owner: what waits after it came back from a copy. */
  returnRelease?: () => JSX.Element;
  /** For the community's owner: list of blocked accounts linking to each profile. */
  blockedAccounts?: () => JSX.Element;
}
export interface CommunityAccountProps {
  integration: CommunityProfileIntegration;
  navigate: (href: string) => void;
  signIn: () => Promise<void>;
  logout: () => Promise<void>;
  logoutAll?: () => Promise<void>;
  canSignIn: boolean;
  /** Drawn under the person's name. */
  communityName?: string;
  /** The community posts videos, so a person's posts include theirs. */
  publicVideo?: boolean;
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
    "authenticated" | "authorId" | "mossAddress" | "csrf" | "blocked" | "operator"
  > | null;
  /** Invalidate the public profile and the feed's author projections. */
  onProfileSaved?: () => void;
  onLeaderboard?: () => void;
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
  publicVideo: boolean,
  invalidate: () => void,
  avatar: () => string | undefined,
): ProfileActivityDependencies {
  const { authorId } = profile;
  const author = (from: PublicProfile) => ({
    technicalAuthorId: authorId,
    authorHandle: from.displayName ?? fallbackUserName(authorId),
    authorAvatarSrc: publicService ? avatar() : from.avatarRef ?? undefined,
    authorHref: publicHref(authorId),
  });
  type Item = ProfileActivityItem & { readonly at?: number };
  const songs = async (cursor: string | null, signal: AbortSignal) => {
    try {
      const page = await client.activity(authorId, cursor, signal);
      return {
        nextCursor: page.nextCursor,
        items: page.items.map((song): Item => {
          const at = song.manifest.publishedAt && song.manifest.publishedAt * 1000;
          return {
            kind: "post",
            at: at || undefined,
            activity_id: song.manifest.postId,
            community_id: profile.communityId,
            href: song.postUrl,
            post: {
              ...author(page.profile),
              id: song.manifest.postId,
              kind: "song",
              title: song.manifest.title,
              mediaTitle: song.manifest.title,
              mediaArtist: song.artist,
              mediaSrc: memberSongArtworkSrc(song),
              body: "",
              publishedAt: at ? new Date(at).toISOString() : undefined,
              readPlayback: async () => publicPlaybackAccess(song.audioUrl, song.manifest.postId),
            },
          };
        }),
      };
    } catch (error) {
      if (
        !signal.aborted &&
        error instanceof ProfileRequestError &&
        ["profile_activity_changed", "profile_cursor_expired"].includes(error.code)
      )
        invalidate();
      throw error;
    }
  };
  const videos = async (cursor: string | null, signal: AbortSignal) => {
    const page = await client.videos!(authorId, cursor, signal);
    return {
      nextCursor: page.nextCursor,
      items: page.items.map((video): Item => ({
        kind: "post",
        at: video.readyAt,
        activity_id: video.id,
        community_id: profile.communityId,
        post: {
          ...author(profile),
          id: video.id,
          kind: "video",
          title: video.title,
          body: "",
          publishedAt: new Date(video.readyAt).toISOString(),
          get video() {
            return <PostedVideo item={video} />;
          },
          readPlayback: async () => {
            throw new Error("Videos play in place");
          },
        },
      })),
    };
  };
  const read = newestFirst<Item>(songs, publicVideo && client.videos ? videos : undefined);
  return {
    loadPage: async ({ profileId, cursor, signal }) => {
      if (profileId !== authorId) throw new Error("profile_authority_changed");
      return read(cursor, signal);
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
  const restrictedOwn = () => !props.authorId && (props.session?.blocked === true || isAccountRestricted());
  const [signingOut, setSigningOut] = createSignal(false);
  const settingsHref = () =>
    fragmentNavigationHref("/#/settings", typeof location === "undefined" ? undefined : new URL(location.href));
  const profile = () => {
    if (restrictedOwn()) return undefined;
    const current = view();
    return current.kind === "ready"
      ? "profile" in current
        ? current.profile
        : current.owner.profile
      : undefined;
  };
  const avatar = createMemberPicture(() => profile()?.avatarRef ?? undefined);
  const cover = createMemberPicture(() => profile()?.coverRef ?? undefined);
  const dependencies = createMemo(() => {
    activityEpoch();
    const value = profile(),
      client = props.integration.client();
    return value && client
      ? activityDependencies(client, value, props.publicVideo === true,
          () => setActivityEpoch((epoch) => epoch + 1), avatar)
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
      session.operator !== true ||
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
          when={view().kind !== "anonymous" || restrictedOwn()}
          fallback={<CommunityAccountSettings {...props} profile />}
        >
          <main
            class="mx-auto flex w-full max-w-[640px] flex-col gap-4 px-5 py-8 [--state-above:calc(var(--shell-above,0rem)_+_2rem)] [--state-below:calc(var(--shell-below,0rem)_+_2rem)] md:[--state-above:2rem]"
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
              when={restrictedOwn() || (view().kind === "unavailable" && !isCheckingAccountRestricted())}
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
              <Show when={!restrictedOwn()} fallback={
                <ErrorState
                  page="whole" tone="calm" headingLevel="h1"
                  title={accountRestrictedSentence()} {...wordsAttrs(accountRestrictedSentence())}
                  primaryAction={{ label: "Settings", href: settingsHref() }}
                  secondaryAction={props.canSignOut ? {
                    label: signingOut() ? "Signing out…" : "Sign out", disabled: signingOut(),
                    onClick: () => { if (signingOut()) return; setSigningOut(true); void props.logout().catch(() => {}).finally(() => setSigningOut(false)); },
                  } : undefined}
                />
              }>
              <Show
                when={!gone()}
                fallback={
                  <ErrorState
                    page="whole"
                    tone="calm"
                    headingLevel="h1"
                    title="This profile is unavailable"
                  />
                }
              >
                <CouldNotLoad
                  thing="this profile"
                  onRetry={() =>
                    props.authorId
                      ? setRetry((value) => value + 1)
                      : void props.integration.controller()?.load()
                  }
                  onSignOut={
                    !props.authorId && props.canSignOut
                      ? () =>
                          void props.logout().catch(() => {
                            toast.error("That didn’t work. Try again.");
                          })
                      : undefined
                  }
                />
              </Show>
              </Show>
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
              communityName={props.communityName}
              avatarRef={avatar()}
              coverRef={cover()}
              bio={value().bio}
              servingOrigin={
                typeof location === "undefined" ? undefined : location.origin
              }
              onBack={
                props.authorId ? () => props.navigate("/#/community") : undefined
              }
              moreActions={moreActions()}
              controlBesideName={owns()}
              settingsControl={
                <Show
                  when={owns()}
                  fallback={
                    <Show when={moderation()} keyed>
                      {(target) => <ProfileModeration {...target} />}
                    </Show>
                  }
                >
                  <a
                    class={buttonVariants({
                      variant: "outline",
                      class: "w-full rounded-lg bg-transparent md:w-32",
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
                  <Show when={props.canGetHandle}>
                    <Button
                      class="w-full rounded-lg md:w-auto"
                      onClick={() => props.getHandle?.()}
                    >
                      Claim handle
                    </Button>
                  </Show>
                </Show>
              }
            >
              <Show when={owns() && props.onLeaderboard}>
                {(open) => <LeaderboardLink onOpen={() => open()()} />}
              </Show>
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
