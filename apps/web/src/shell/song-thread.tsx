// Adapt the approved Screens/Posts/Post thread from test/song-engagement.tsx.
import { For, Show } from "solid-js";
import {
  Button, CommentPill, CommunityAvatar, IconArrowUp, IconChatCircle, Input, VotePill, cn,
} from "../design-system.ts";
import { ContentOverflowMenu } from "./reference/content-overflow-menu.tsx";
import { compactRelativeTime } from "./reference/relative-time.ts";
import type { Discussion } from "./song-discussion.ts";
import type { Comment, Vote } from "./song-discussion-client.ts";

function Votes(props: {
  discussion: Discussion; label: string; row: { score: number; viewerVote: Vote }; id: string | null;
}) {
  return (
    <div role="group" aria-label={`Votes on ${props.label}`} class="flex [&_button:focus-visible]:ring-2 [&_button:focus-visible]:ring-ring">
      <VotePill allowClear score={props.row.score} viewerVote={props.row.viewerVote}
        busy={props.discussion.locked()} onVote={vote => props.discussion.vote(props.id, vote)} />
    </div>
  );
}

export function SongActions(props: { discussion: Discussion; title: string }) {
  const discussion = props.discussion;
  return (
    <>
      <Show when={discussion.songVote()}>
        {vote => <Votes discussion={discussion} row={vote()} label={props.title} id={null} />}
      </Show>
      <Show when={discussion.thread()}>
        {thread => (
          <CommentPill count={thread().commentCount} disabled={discussion.locked()}
            class="focus-visible:ring-2 focus-visible:ring-ring max-[360px]:px-3"
            onComment={() => void discussion.compose()} />
        )}
      </Show>
    </>
  );
}

function Message(props: { row: Comment; discussion: Discussion }) {
  const discussion = props.discussion;
  const handle = () => props.row.handle?.trim() || "Community member";
  const date = () => new Date(props.row.createdAt).toISOString();
  return (
    <div class={cn("flex min-w-0 flex-col gap-2", props.row.parentId && "border-s-2 border-border-soft ps-4")}>
      <div class="flex items-center gap-2 text-sm">
        <CommunityAvatar communityId={props.row.authorId} displayName={handle()} size="xs" />
        <span class="truncate font-medium" dir="auto">{handle()}</span>
        <time class="shrink-0 text-muted-foreground" datetime={date()} title={date()}>{compactRelativeTime(date())}</time>
        <Show when={discussion.verified() && props.row.moderation}>
          {action => (
            <div class="ms-auto">
              <ContentOverflowMenu inline label="Comment options" actions={[{
                label: action() === "delete" ? "Delete" : "Remove",
                disabled: discussion.locked(),
                run: () => void discussion.moderate(props.row.id, action()),
              }]} />
            </div>
          )}
        </Show>
      </div>
      <p dir="auto" class="whitespace-pre-wrap text-base leading-6 [overflow-wrap:anywhere]">{props.row.body}</p>
      <div class="flex items-center gap-2">
        <Votes discussion={discussion} row={props.row} id={props.row.id}
          label={`${props.row.parentId ? "reply" : "comment"} by ${handle()}`} />
        <Show when={!props.row.parentId}>
          <button type="button" disabled={discussion.locked()} onClick={() => void discussion.compose(props.row.id)}
            class="flex h-11 items-center gap-2 rounded-full border border-border-soft px-4 font-medium text-muted-foreground hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
            <IconChatCircle class="size-[22px]" /> Reply
          </button>
        </Show>
      </div>
    </div>
  );
}

export function SongThread(props: { discussion: Discussion; handle?: string | null; avatar?: string | null }) {
  const discussion = props.discussion;
  const held = () => !!discussion.songVote() && !discussion.thread();
  const label = () => discussion.replying() ? "Add a reply" : "Add a comment";
  const verifyRetry = () => !discussion.verified() && discussion.pendingComment() && !discussion.missingParent();
  const sendLabel = () => (discussion.replying() ? "Send reply" : "Send comment") +
    (discussion.pendingComment() ? " again" : "");
  return (
    <section aria-label="Comments" class="flex min-w-0 flex-col gap-5 pt-5">
      <Show when={discussion.thread()}>
        {thread => (
          <div class="fixed inset-x-0 bottom-0 z-30 border-t border-border-soft bg-background px-5 pt-3 pb-[calc(1rem+env(safe-area-inset-bottom))] md:static md:border-0 md:p-0">
            <Show when={discussion.canDraft() && !verifyRetry()} fallback={
              <Show when={discussion.canJoin()} fallback={
                <p class="text-sm text-muted-foreground">
                  {thread().viewer?.access === "blocked" ? "You can’t vote or comment here." : "Human verification is unavailable. You can still read and listen."}
                </p>
              }>
                <Show when={verifyRetry()} fallback={
                  <Button class="w-full" disabled={discussion.locked()} onClick={() => void discussion.compose()}>Join to comment</Button>
                }>
                  <p role="status">Verify to check your unconfirmed change.</p>
                  <Button disabled={discussion.busy()} onClick={() => void discussion.verify()}>Verify</Button>
                </Show>
              </Show>
            }>
              <Show when={discussion.replying()}>
                <div class="flex min-h-11 items-center justify-between gap-2">
                  <span role="status" class="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                    {discussion.missingParent() ? "The original comment is no longer available. You can copy your reply."
                      : "Replying to " + (discussion.target()?.handle || "Community member")}
                  </span>
                  <Button variant="ghost" disabled={discussion.locked()} onClick={discussion.cancelReply}>Cancel</Button>
                </div>
              </Show>
              <Show when={discussion.pendingComment() && !discussion.busy()}>
                <p role="alert" class="text-sm">Couldn’t confirm your change.</p>
              </Show>
              <form aria-label="Comment on this song" class="flex w-full items-center gap-2"
                onSubmit={event => { event.preventDefault(); void discussion.submit(); }}>
                <CommunityAvatar communityId={thread().viewer!.authorId} avatarSrc={props.avatar ?? undefined}
                  displayName={props.handle || "Community member"} size="sm" />
                <Input ref={discussion.bind} aria-label={label()} placeholder={label()} class="h-11 min-w-0 flex-1"
                  readonly={discussion.inputLocked()} value={discussion.text()}
                  onInput={event => discussion.edit(event.currentTarget.value)} />
                <Button type="submit" aria-label={sendLabel()}
                  class="size-11 shrink-0 px-0" disabled={discussion.locked() || discussion.missingParent() || !discussion.text().trim() || discussion.tooLong()}>
                  <IconArrowUp class="size-5" />
                </Button>
              </form>
              <Show when={discussion.tooLong()}><p role="alert">Use at most 1,000 characters.</p></Show>
            </Show>
            <Show when={discussion.savedOffPage()}>
              <p role="alert" aria-live="assertive" class="mt-1 text-sm md:mt-5">{discussion.notice()}</p>
            </Show>
          </div>
        )}
      </Show>
      {/* A background read should not interrupt a player or owner action. */}
      <Show when={held() || (discussion.notice() && !discussion.savedOffPage())}>
        <div role={discussion.thread() ? "alert" : undefined}
          aria-live={discussion.thread() ? "assertive" : "polite"}
          class="flex flex-wrap items-center gap-2 text-sm">
          <Show when={held()}>
            <span>Comments are temporarily unavailable.</span>
            <Show when={discussion.uncertain() && !discussion.busy()}>
              <span role="alert">Couldn’t confirm your change.</span>
            </Show>
          </Show>
          {discussion.notice()}
          <Show when={!discussion.thread()}>
            <Button variant="secondary" disabled={discussion.busy()} onClick={() => void discussion.load()}>Retry comments</Button>
          </Show>
        </div>
      </Show>
      <Show when={discussion.thread() && discussion.uncertain() && !discussion.busy()}>
        <div class="flex flex-wrap items-center gap-2 text-sm">
          <Show when={!discussion.verified() || !discussion.pendingComment()}>
            <span role="alert">Couldn’t confirm your change.</span>
          </Show>
          <Button variant="secondary" onClick={() => void discussion.load()}>Retry comments</Button>
        </div>
      </Show>
      <For each={discussion.thread()?.comments} keyed={row => row.id}>
        {row => <Message row={row()} discussion={discussion} />}
      </For>
      <Show when={discussion.thread()?.nextCursor}>
        <Button variant="secondary" disabled={discussion.busy()} onClick={() => void discussion.load(true)}>More comments</Button>
      </Show>
    </section>
  );
}
