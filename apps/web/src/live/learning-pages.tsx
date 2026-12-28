import { createMemo, onCleanup, Show, untrack } from "solid-js";
import { StudyPage } from "../study/page.tsx";
import type { StudySong } from "../../../../packages/study/lesson.ts";
import { createStudyStartHandoff, type StudyStartHandoff } from "../study/client.ts";
import { KaraokePage } from "../karaoke/page.tsx";
import { createSavedStudyHistory } from "../study/saved-history.ts";
import {
  createSavedKaraokeHistory,
  type KaraokeHistoryTicket,
} from "../karaoke/saved-history.ts";
import { karaokeStreak, studyStreak } from "../study/earned-streak.ts";
import { sameValues } from "./same-values.ts";
import type { KaraokeWallet } from "./learning-consent.ts";
import type { LearningActionOwner } from "./learning-action-owner.ts";

export function createSavedLearningHistory(
  studySession: Parameters<typeof createSavedStudyHistory>[0],
  studyOwner: Parameters<typeof createSavedStudyHistory>[1],
  karaokeSession: Parameters<typeof createSavedKaraokeHistory>[0],
) {
  return {
    study: createSavedStudyHistory(studySession, studyOwner),
    karaoke: createSavedKaraokeHistory(karaokeSession),
  };
}
export type SavedLearningHistory = ReturnType<typeof createSavedLearningHistory>;
export type CreateSavedLearningHistory = typeof createSavedLearningHistory;

export interface LearningPageRoute {
  kind: "study" | "sing";
  postId: string;
  title: string;
  lessonId?: string;
}
export interface LearningPageMountProps {
  communityId: string;
  route: LearningPageRoute | null;
  account: string | null;
  /** The visitor was signed in a moment ago. */
  sessionEnded?: boolean;
  csrf: string;
  wallet: KaraokeWallet;
  serviceMode?: "internal";
  privateKaraoke?: boolean;
  studyRuntime?: "private-v5";
  signInPermission: boolean;
  actions: LearningActionOwner;
  /** The open song's cover. A later feed may bring one. */
  artworkSrc?: string;
  onExit(): void;
  onConnect(): void;
  /** Read the acknowledged URL again when a new owner is mounted. */
  studyLessonAtMount?(postId: string): string | undefined;
  /** What the public answer of a moment ago says of the song, if it does. */
  studySongAtMount?(postId: string): StudySong | undefined;
  onLessonOpened(lessonId: string, runtime?: "private-v5"): void;
  historyGeneration?: number;
  onKaraokeHistory?: (
    ticket: KaraokeHistoryTicket | null,
    generation: number,
  ) => void;
  onHistoryFactory?: (create: CreateSavedLearningHistory) => void;
}

/** A new URL, session or community disposes the original page/controller. A
 * later answer about the community does so only if this activity runs on it. */
export function LearningPageMount(props: LearningPageMountProps) {
  props.onHistoryFactory?.(createSavedLearningHistory);
  // Survives only the keyed page owners below. Different communities, accounts,
  // CSRF sessions and posts can never borrow another pending start.
  const starts = new Map<string, StudyStartHandoff>();
  onCleanup(() => starts.clear());
  function studyStart(postId: string) {
    const owner = { communityId: props.communityId, account: props.account ?? "", csrf: props.csrf, postId };
    const key = JSON.stringify([owner.communityId, owner.account, owner.csrf, owner.postId]);
    let handoff = starts.get(key);
    if (!handoff) { handoff = createStudyStartHandoff(owner); starts.set(key, handoff); }
    return handoff;
  }
  const snapshot = createMemo(() => {
    const route = props.route;
    return route && props.communityId
      ? {
          route,
          communityId: props.communityId,
          account: props.account,
          csrf: props.csrf,
          signInPermission: props.signInPermission,
          serviceMode: route.kind === "sing" ? props.serviceMode : undefined,
          privateKaraoke: route.kind === "sing" ? props.privateKaraoke : undefined,
          studyRuntime: route.kind === "study" ? props.studyRuntime : undefined,
          historyGeneration: props.historyGeneration ?? 0,
        }
      : null;
  }, { equals: (before, after) => sameValues(before, after) });
  return (
    <Show when={snapshot()} keyed>
      {(owner) => {
        const lease = props.actions.claim();
        onCleanup(lease.release);
        // Read once here: an open Study writes its lesson into the address, and
        // that is no reason to mount it again.
        const { lessonId, start, song } = untrack(() => owner.route.kind === "study"
          ? {
              lessonId: props.studyLessonAtMount?.(owner.route.postId) ?? owner.route.lessonId,
              start: studyStart(owner.route.postId),
              song: props.studySongAtMount?.(owner.route.postId),
            }
          : { lessonId: undefined, start: undefined, song: undefined });
        const onLessonOpened = (lessonId: string) => {
          if (!lease.current()) return;
          if (owner.studyRuntime === "private-v5") props.onLessonOpened(lessonId, owner.studyRuntime);
          else props.onLessonOpened(lessonId);
        };
        return (
          <div
            class={
              owner.route.kind === "study"
                ? "live-study-overlay"
                : "live-karaoke-overlay"
            }
          >
            <Show
              when={owner.route.kind === "study"}
              fallback={
                <KaraokePage
                  communityId={owner.communityId}
                  onHistoryTicket={(ticket) => {
                    if (!lease.current()) return;
                    if (
                      ticket &&
                      (ticket.communityId !== owner.communityId ||
                        ticket.postId !== owner.route.postId ||
                        ticket.wallet !== owner.account?.toLowerCase())
                    )
                      return;
                    props.onKaraokeHistory?.(ticket, owner.historyGeneration);
                  }}
                  account={owner.account}
                  sessionEnded={props.sessionEnded}
                  postId={owner.route.postId}
                  title={owner.route.title}
                  artworkSrc={props.artworkSrc}
                  csrf={owner.csrf}
                  wallet={props.wallet}
                  serviceMode={owner.serviceMode}
                  privateKaraoke={owner.privateKaraoke}
                  signInPermission={owner.signInPermission}
                  completionCapability={karaokeStreak(owner, lease.current)}
                  onExit={props.onExit}
                  onConnect={props.onConnect}
                  onLearningActions={lease.publish}
                />
              }
            >
              <StudyPage
                account={owner.account}
                sessionEnded={props.sessionEnded}
                postId={owner.route.postId}
                title={owner.route.title}
                csrf={owner.csrf}
                wallet={props.wallet}
                lessonId={lessonId}
                signInPermission={owner.signInPermission}
                studyRuntime={owner.studyRuntime}
                startHandoff={start}
                song={song}
                completionCapability={studyStreak(owner, lease.current)}
                onExit={props.onExit}
                onConnect={props.onConnect}
                onLessonOpened={onLessonOpened}
                onLearningActions={lease.publish}
              />
            </Show>
          </div>
        );
      }}
    </Show>
  );
}
