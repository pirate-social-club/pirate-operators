// Offline fixtures for Screens/Posts/Post and Parts/Rewards/SongEarnSheet.
// Only the catalog owns a thread. The public song route supplies no discussion.
import { createSignal, For, Show } from "solid-js";
import {
  Button, CommentPill, CommunityAvatar, IconArrowUp, IconCaretRight, IconChatCircle,
  IconChatCircleDots, IconMicrophoneStage, IconVideoCamera, Input, Modal, ModalContent,
  ModalDescription, ModalHeader, ModalTitle, RewardPill, VotePill, cn,
} from "../src/design-system.ts";
import { SongDetailScreen, type SongDetailScreenProps } from "../src/shell/song-detail-screen.tsx";
import type {
  SongActivityKind,
  SongActivityReward,
  SongRewardKind,
} from "../src/shell/reference/your-songs-page.tsx";

export interface SongEarnActivity {
  readonly kind: SongActivityKind;
  readonly label: string;
  readonly href: string;
  readonly rewards: readonly SongActivityReward[];
  readonly onClick?: (href: string) => void;
}

export interface PostCommentReply {
  readonly id: string;
  readonly authorHandle: string;
  readonly authorAvatarSrc?: string;
  readonly authorPersonaId?: string;
  readonly ageLabel: string;
  readonly replyingTo?: string;
  readonly body: string;
  readonly voteCount: number;
}

export interface PostComment extends PostCommentReply {
  readonly replies?: readonly PostCommentReply[];
}

function rewardToneClass(kind: SongRewardKind): string {
  if (kind === "lottery") return "text-warning";
  if (kind === "usdc") return "text-success";
  return "text-info";
}

function EarnActivityIcon(props: { kind: SongActivityKind }) {
  if (props.kind === "study") return <IconChatCircleDots class="size-6" />;
  if (props.kind === "karaoke") return <IconMicrophoneStage class="size-6" />;
  return <IconVideoCamera class="size-6" />;
}

function Rewards(props: { earnActivities: readonly SongEarnActivity[] }) {
  const [earnOpen, setEarnOpen] = createSignal(false);
  let earnSheetFocusTarget: HTMLDivElement | undefined;
  return (
    <>
      <RewardPill activityCount={props.earnActivities.length} onOpen={() => setEarnOpen(true)} />
      <Modal open={earnOpen()} onOpenChange={setEarnOpen}>
        <ModalContent
          mobileSide="bottom"
          hideCloseButtonOnMobile
          class="gap-0 border-border-soft bg-background px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] md:w-[min(100%-2rem,544px)] md:rounded-xl md:border-border md:bg-background md:p-6"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const target =
              earnSheetFocusTarget ??
              (event.currentTarget instanceof HTMLElement
                ? event.currentTarget
                : null);
            target?.focus({ preventScroll: true });
          }}
        >
          <div
            ref={(el: HTMLDivElement) => {
              earnSheetFocusTarget = el;
            }}
            tabindex={-1}
            class="flex flex-col outline-none"
          >
            <div
              aria-hidden="true"
              class="mx-auto mb-3 h-1.5 w-12 rounded-full bg-border md:hidden"
            />
            <ModalHeader class="gap-1.5 space-y-0 pe-0 text-start md:pe-10">
              <ModalTitle class="text-2xl leading-[30px] font-semibold tracking-tight text-foreground md:text-3xl md:leading-[37px]">
                Rewards
              </ModalTitle>
              <ModalDescription class="text-base leading-7 text-muted-foreground">
                Each activity pays its own rewards.
              </ModalDescription>
            </ModalHeader>
            <Show when={props.earnActivities?.length}>
              <div class="flex flex-col gap-1 pt-3">
                <For each={props.earnActivities}>
                  {(activity) => (
                    <button
                      type="button"
                      class="flex w-full items-center gap-2.5 rounded-lg py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:gap-3"
                      onClick={() => {
                        setEarnOpen(false);
                        activity.onClick?.(activity.href);
                      }}
                    >
                      <span class="grid size-12 shrink-0 place-items-center rounded-lg bg-card text-foreground">
                        <EarnActivityIcon kind={activity.kind} />
                      </span>
                      <span class="flex min-w-0 flex-1 flex-col">
                        <span class="text-base leading-6 font-medium text-foreground">
                          {activity.label}
                        </span>
                        <span class="flex flex-nowrap items-center gap-1 overflow-x-auto pt-1.5">
                          <For each={activity.rewards}>
                            {(reward) => (
                              <span
                                class={cn(
                                  "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-full bg-card px-1.5 text-[13px] leading-5 font-semibold sm:px-2 sm:text-sm",
                                  rewardToneClass(reward.kind),
                                )}
                              >
                                {reward.label}
                              </span>
                            )}
                          </For>
                        </span>
                      </span>
                      <span class="flex h-12 w-5 shrink-0 items-center justify-center text-muted-foreground sm:w-6">
                        <IconCaretRight class="size-5" />
                      </span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </ModalContent>
      </Modal>
    </>
  );
}

type Vote = "up" | "down" | null;
type Action = () => void;
export interface Access {
  ready: () => boolean;
  request: (action: Action, focus?: "composer") => void;
}
const member: Access = { ready: () => true, request: action => action() };

// The parent keeps one instance per song across Back. Drafts never leave this tab.
export function createDiscussion(initial: readonly PostComment[], access = member) {
  const [comments, setComments] = createSignal(initial);
  const [votes, setVotes] = createSignal<Record<string, Vote>>({});
  const [target, setTarget] = createSignal<PostComment>();
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  const draftKey = () => target()?.id ?? "post";
  const draft = () => drafts()[draftKey()] ?? "";
  const edit = (text: string) => setDrafts(prev => ({ ...prev, [draftKey()]: text }));
  const count = () => comments().reduce((total, comment) => total + 1 + (comment.replies?.length ?? 0), 0);
  const submit = () => {
    const body = draft().trim();
    if (!access.ready() || !body) return;
    const row = {
      id: "local-" + count(), authorHandle: "harbor.8s28", authorPersonaId: "harbor.8s28",
      ageLabel: "now", body, voteCount: 0,
    };
    const parent = target();
    setComments(current => parent
      ? current.map(c => c.id === parent.id ? { ...c, replies: [...(c.replies ?? []), row] } : c)
      : [row, ...current]);
    edit("");
    setTarget(undefined);
  };
  return {
    access, comments, target, setTarget, count, submit, draft, edit,
    vote: (id: string) => votes()[id] ?? null,
    cast: (id: string, vote: Vote) => access.request(() => setVotes(prev => ({ ...prev, [id]: vote }))),
  };
}

type Discussion = ReturnType<typeof createDiscussion>;

function Votes(props: { thread: Discussion; id: string; label: string; score: number }) {
  const vote = () => props.thread.vote(props.id);
  return (
    <div role="group" aria-label={`Votes on ${props.label}`} class="flex [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-ring">
      <VotePill allowClear score={props.score + (vote() === "up" ? 1 : vote() === "down" ? -1 : 0)}
        viewerVote={vote()} onVote={value => props.thread.cast(props.id, value)} />
    </div>
  );
}

export function PostActions(props: {
  thread: Discussion;
  title: string;
  onComment: () => void;
  activities?: readonly SongEarnActivity[];
}) {
  return (
    <div class="flex flex-wrap items-center gap-2 [&>button:focus-visible]:ring-2 [&>button:focus-visible]:ring-ring max-[360px]:[&>button]:px-3">
      <Votes thread={props.thread} id="post" label={props.title} score={18} />
      <CommentPill count={props.thread.count()} onComment={props.onComment} />
      <Show when={props.activities?.length}><Rewards earnActivities={props.activities!} /></Show>
    </div>
  );
}

function Message(props: { row: PostCommentReply; thread: Discussion; reply?: () => void }) {
  return (
    <div class={cn("flex flex-col gap-2", !props.reply && "border-l-2 border-border-soft pl-4")}>
      <div class="flex items-center gap-2 text-sm">
        <CommunityAvatar avatarSrc={props.row.authorAvatarSrc} communityId={props.row.authorPersonaId ?? props.row.id}
          displayName={props.row.authorHandle} size="xs" />
        <span class="truncate font-medium">{props.row.authorHandle}</span>
        <span class="text-muted-foreground">{props.row.ageLabel}</span>
      </div>
      <Show when={props.row.replyingTo}><p class="text-sm text-muted-foreground">Replying to {props.row.replyingTo}</p></Show>
      <p class="text-base leading-6 [overflow-wrap:anywhere]">{props.row.body}</p>
      <div class="flex items-center gap-2">
        <Votes thread={props.thread} id={props.row.id} score={props.row.voteCount}
          label={`${props.reply ? "comment" : "reply"} by ${props.row.authorHandle}`} />
        <Show when={props.reply}>
          <button type="button" onClick={props.reply}
            class="flex h-11 items-center gap-2 rounded-full border border-border-soft px-4 font-medium text-muted-foreground hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
            <IconChatCircle class="size-[22px]" /> Reply
          </button>
        </Show>
      </div>
    </div>
  );
}

export function PlannedSong(props: SongDetailScreenProps & {
  thread: Discussion;
  earnActivities: readonly SongEarnActivity[];
  onSwitchProfile?: () => void;
}) {
  let composer: HTMLDivElement | undefined;
  const focus = () => requestAnimationFrame(() => composer?.querySelector("input")?.focus());
  const compose = (parent?: PostComment) => props.thread.access.request(() => {
    props.thread.setTarget(parent);
    focus();
  }, "composer");
  const target = () => props.thread.target();
  return (
    <SongDetailScreen {...props}
      mainClass={props.mainClass ?? (target() ? "pb-36 md:pb-12" : "pb-24 md:pb-12")}
      // The screen draws its own rewards button for earnActivities.
      cardActions={<PostActions thread={props.thread} title={props.post?.mediaTitle ?? props.post?.title ?? "song"}
        onComment={() => compose()} />}
      discussion={<>
        <div class="fixed inset-x-0 bottom-0 z-30 border-t border-border-soft bg-background px-5 pb-[calc(1rem+env(safe-area-inset-bottom))] md:static md:border-0 md:px-0 md:pb-1">
          <Show when={target()}>
            {parent => (
              <div class="flex h-11 items-center justify-between gap-2">
                <span role="status" class="truncate text-sm text-muted-foreground">Replying to {parent().authorHandle}</span>
                <Button variant="ghost" onClick={() => compose()}>Cancel</Button>
              </div>
            )}
          </Show>
          <div ref={el => { composer = el; }} class="pt-3 md:pt-4">
            <Show when={props.thread.access.ready()} fallback={
              <Button class="w-full" onClick={() => compose()}>Join to comment</Button>
            }>
              <form aria-label="Comment on this song" class="flex w-full items-center gap-2"
                onSubmit={event => { event.preventDefault(); props.thread.submit(); focus(); }}>
                <Show when={props.onSwitchProfile} fallback={<CommunityAvatar communityId="harbor.8s28" displayName="harbor.8s28" size="sm" />}>
                  <button type="button" aria-label="Switch profile" class="rounded-full focus-visible:ring-2 focus-visible:ring-ring" onClick={props.onSwitchProfile}>
                    <CommunityAvatar communityId="harbor.8s28" displayName="harbor.8s28" size="sm" />
                  </button>
                </Show>
                <Input aria-label={target() ? "Add a reply" : "Add a comment"}
                  placeholder={target() ? "Add a reply" : "Add a comment"} class="h-11 min-w-0 flex-1"
                  value={props.thread.draft()} onInput={event => props.thread.edit(event.currentTarget.value)} />
                <Button type="submit" aria-label={target() ? "Send reply" : "Send comment"}
                  class="size-11 shrink-0 px-0" disabled={!props.thread.draft().trim()}><IconArrowUp class="size-5" /></Button>
              </form>
            </Show>
          </div>
        </div>
        <section aria-label="Comments" class="flex flex-col gap-5 pt-5">
          <For each={props.thread.comments()}>
            {comment => (
              <div class="flex flex-col gap-4">
                <Message row={comment} thread={props.thread} reply={() => compose(comment)} />
                <For each={comment.replies}>
                  {reply => <Message row={reply} thread={props.thread} />}
                </For>
              </div>
            )}
          </For>
        </section>
      </>}
    />
  );
}
