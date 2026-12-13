import { createMemo, onCleanup, Show } from "solid-js";
import { StudyPage } from "../study/page.tsx";
import { createStudyStartHandoff, type StudyStartHandoff } from "../study/client.ts";
import { KaraokePage } from "../karaoke/page.tsx";
import type { KaraokeHistoryTicket } from "../karaoke/saved-history.ts";
import type { KaraokeWallet } from "./learning-consent.ts";
import type { LearningActionOwner } from "./learning-action-owner.ts";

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
  onLessonOpened(lessonId: string, runtime?: "private-v5"): void;
  historyGeneration?: number;
  onKaraokeHistory?: (
    ticket: KaraokeHistoryTicket | null,
    generation: number,
  ) => void;
}

/** A new URL, session or community disposes the original page/controller. */
export function LearningPageMount(props: LearningPageMountProps) {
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
          route: {
            ...route,
            lessonId: route.kind === "study"
              ? props.studyLessonAtMount?.(route.postId) ?? route.lessonId
              : undefined,
          },
          communityId: props.communityId,
          account: props.account,
          csrf: props.csrf,
          signInPermission: props.signInPermission,
          serviceMode: props.serviceMode,
          privateKaraoke: route.kind === "sing" ? props.privateKaraoke : undefined,
          studyRuntime: route.kind === "study" ? props.studyRuntime : undefined,
          studyStart: route.kind === "study" ? studyStart(route.postId) : undefined,
          historyGeneration: props.historyGeneration ?? 0,
        }
      : null;
  });
  return (
    <Show when={snapshot()} keyed>
      {(owner) => {
        const lease = props.actions.claim();
        onCleanup(lease.release);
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
                  postId={owner.route.postId}
                  title={owner.route.title}
                  artworkSrc={props.artworkSrc}
                  csrf={owner.csrf}
                  wallet={props.wallet}
                  serviceMode={owner.serviceMode}
                  privateKaraoke={owner.privateKaraoke}
                  signInPermission={owner.signInPermission}
                  onExit={props.onExit}
                  onConnect={props.onConnect}
                  onLearningActions={lease.publish}
                />
              }
            >
              <StudyPage
                account={owner.account}
                postId={owner.route.postId}
                title={owner.route.title}
                csrf={owner.csrf}
                wallet={props.wallet}
                lessonId={owner.route.lessonId}
                signInPermission={owner.signInPermission}
                studyRuntime={owner.studyRuntime}
                startHandoff={owner.studyStart}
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
