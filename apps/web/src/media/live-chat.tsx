// Live chat over a phone's picture and beside a computer's (Paper Flows/Live/Chat, a2OD9).
import { createEffect, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { Avatar, Button, cn, IconArrowUp, IconChatCircle, Input } from "../design-system.ts";
import { createMemberPicture } from "../live/member-picture.ts";
import type { LiveChatWords } from "./live-chat-locale.ts";

export interface LiveChatMessage {
  /** The same for as long as the message is shown. */
  readonly id: string;
  readonly authorId: string;
  /** Set by the server. Without it a viewer's page compares the author with the live's. */
  readonly isHost?: boolean;
  /** As everywhere else, `name.tld`. */
  readonly name: string;
  readonly avatar?: string;
  /** Plain text. An address in it is not a link. */
  readonly text: string;
}

/** What the live pages need of a chat. Without one they show none. */
export interface LiveChat {
  /** Oldest first, at most the last 50. */
  readonly messages: () => readonly LiveChatMessage[];
  readonly access: () => "ready" | "signed-out" | "signing-in";
  /** Answers once the message is in `messages`. Only a person's own Send calls it. */
  readonly send: (text: string) => Promise<"sent" | "too-fast" | "failed" | "paused">;
  /** Opens sign-in over the live, which keeps playing. */
  readonly signIn: () => void;
  /** True while the owner has paused chat on this running Live. */
  readonly paused?: () => boolean;
}

export const LIVE_CHAT_TEXT_LIMIT = 200;

/** What a page remembers of its chat while the chat itself comes and goes: a
 * draft outlives a hidden chat, a turned phone and a sign-in. */
export function createLiveChatView() {
  const [open, setOpen] = createSignal(true);
  const [draft, setDraft] = createSignal("");
  const [problem, setProblem] = createSignal<"too-fast" | "failed" | null>(null);
  const [sending, setSending] = createSignal(false);
  const [writing, setWriting] = createSignal(false, { ownedWrite: true });
  /** How many messages went out: each brings its writer back to the newest. */
  const [sent, setSent] = createSignal(0);
  return { sent, setSent, open, setOpen, draft, setDraft, problem, setProblem, sending, setSending, writing, setWriting };
}
export type LiveChatView = ReturnType<typeof createLiveChatView>;

/** How much of the page's lower edge a phone's keyboard covers. The page keeps
 * its height under one, so whatever must stay above it has to be told. */
export function createKeyboardCover() {
  const [covered, setCovered] = createSignal(0);
  const seen = window.visualViewport;
  if (seen) {
    // A page that was zoomed in also sees less of itself, without a keyboard.
    const measure = () => setCovered(seen.scale > 1.01 ? 0 : Math.max(0, Math.round(window.innerHeight - seen.height - seen.offsetTop)));
    seen.addEventListener("resize", measure);
    seen.addEventListener("scroll", measure);
    onCleanup(() => {
      seen.removeEventListener("resize", measure);
      seen.removeEventListener("scroll", measure);
    });
  }
  return covered;
}

/** The speech bubble. Crossed out, like the microphone, while the chat is hidden. */
export function LiveChatToggle(props: {
  readonly view: LiveChatView;
  readonly words: LiveChatWords;
  readonly variant: "ghost" | "outline";
  readonly class: string;
  readonly iconClass: string;
  readonly strokeClass: string;
}) {
  return (
    <Button
      aria-label={props.view.open() ? props.words.hide : props.words.show}
      class={cn("relative p-0", props.class)}
      onClick={() => props.view.setOpen(!props.view.open())}
      type="button"
      variant={props.variant}
    >
      <IconChatCircle class={props.iconClass} />
      <Show when={!props.view.open()}>
        <span aria-hidden="true" class={cn("absolute w-0.5 -rotate-45 rounded-full bg-current", props.strokeClass)} />
      </Show>
    </Button>
  );
}

function ChatAvatar(props: { message: LiveChatMessage }) {
  const picture = createMemberPicture(() => props.message.avatar);
  return <Avatar class="size-8 shrink-0 text-sm" fallback={props.message.name} src={picture()} size="sm" />;
}

/** `picture`: white, over a video. Otherwise in the page's own colours. */
export function LiveChatMessages(props: {
  readonly chat: LiveChat;
  readonly view: LiveChatView;
  readonly words: LiveChatWords;
  readonly hostId?: string;
  readonly picture: boolean;
  readonly class?: string;
}) {
  let log!: HTMLDivElement;
  let list!: HTMLDivElement;
  // Somebody reading back stays where they are. Everybody else sees the newest.
  let atNewest = true;
  let lastTop = 0;
  const toNewest = () => { if (atNewest) log.scrollTop = log.scrollHeight; };
  // Only a move back up is a person's. A message that just came leaves a gap below too.
  const onScroll = () => {
    if (log.scrollHeight - log.scrollTop - log.clientHeight < 32) atNewest = true;
    else if (log.scrollTop < lastTop) atNewest = false;
    lastTop = log.scrollTop;
  };
  // With 50 shown, one leaves as one comes, and the list keeps its size.
  createEffect(() => props.chat.messages(), () => { toNewest(); });
  createEffect(() => props.view.sent(), () => { atNewest = true; toNewest(); });
  onSettled(() => {
    const sized = new ResizeObserver(toNewest);
    sized.observe(list);
    sized.observe(log);
    return () => sized.disconnect();
  });
  const isHost = (message: LiveChatMessage) =>
    message.isHost ?? (props.hostId !== undefined && message.authorId === props.hostId);
  return (
    <div
      ref={log}
      role="log"
      aria-label={props.words.chat}
      tabindex={0}
      class={cn(
        "min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.class,
      )}
      onScroll={onScroll}
    >
      <div ref={list} class="flex flex-col gap-3">
        <For each={props.chat.messages()} keyed={(message) => message.id}>
          {(message) => (
            <div class="flex items-start gap-2.5" data-live-chat-message>
              <ChatAvatar message={message()} />
              <div class="min-w-0 flex-1">
                <p class="flex items-center gap-2 text-sm font-semibold leading-5">
                  <span class={cn("truncate", props.picture ? "text-white/70" : "text-muted-foreground")}>{message().name}</span>
                  <Show when={isHost(message())}>
                    <span class={cn(
                      "flex h-5 shrink-0 items-center rounded-full px-2 text-xs leading-4",
                      props.picture ? "bg-white/20 text-white" : "bg-secondary text-secondary-foreground",
                    )}>{props.words.host}</span>
                  </Show>
                </p>
                <p class={cn("text-base leading-[22px] [overflow-wrap:anywhere]", props.picture ? "text-white" : "text-foreground")}>
                  {/* Read in its own direction, and on the reader's side beside its writer. */}
                  <bdi>{message().text}</bdi>
                </p>
              </div>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

/** Where one writes, or signs in to write. */
export function LiveChatField(props: {
  readonly chat: LiveChat;
  readonly view: LiveChatView;
  readonly words: LiveChatWords;
  readonly picture: boolean;
}) {
  let form: HTMLFormElement | undefined;
  let field: HTMLInputElement | undefined;
  onCleanup(() => props.view.setWriting(false));
  const { draft, setDraft, problem, setProblem, sending, setSending, setSent } = props.view;
  const send = async () => {
    const text = draft().trim();
    if (!text || sending()) return;
    setProblem(null);
    setSending(true);
    const answer = await props.chat.send(text).catch(() => "failed" as const);
    setSending(false);
    if (answer === "paused") return;
    if (answer !== "sent") return void setProblem(answer);
    setDraft("");
    setSent((count) => count + 1);
  };
  return (
    <Show
      when={props.chat.access() === "ready"}
      fallback={
        <Button
          class={cn("w-full", props.picture && "h-12 border border-white/20 bg-black/55 text-white shadow-none hover:bg-black/70")}
          onClick={() => { if (props.chat.access() === "signed-out") props.chat.signIn(); }}
          type="button"
          variant="secondary"
        >
          {props.words.signIn}
        </Button>
      }
    >
      <form
        ref={(element) => { form = element; }}
        class="grid w-full gap-2"
        onSubmit={(event) => { event.preventDefault(); void send(); }}
        onFocusIn={() => props.view.setWriting(true)}
        onFocusOut={(event) => {
          if (!form?.contains(event.relatedTarget as Node | null)) props.view.setWriting(false);
        }}
      >
        <div class="flex items-center gap-2">
          <Input
            ref={(element: HTMLInputElement) => { field = element; }}
            aria-describedby={problem() ? "live-chat-problem" : undefined}
            aria-invalid={problem() === "failed" ? "true" : undefined}
            aria-label={props.words.write}
            autocomplete="off"
            class={cn(
              "min-w-0 flex-1 focus-visible:border-ring focus-visible:ring-0",
              props.picture && "h-12 border-white/20 bg-black/55 text-white shadow-none placeholder:text-white/70",
            )}
            enterkeyhint="send"
            maxlength={LIVE_CHAT_TEXT_LIMIT}
            name="live-chat"
            onInput={(event) => { setDraft(event.currentTarget.value); setProblem(null); }}
            placeholder={props.words.write}
            // Not disabled while it sends: that would close a phone's keyboard.
            readonly={sending()}
            value={draft()}
          />
          <Show when={draft().trim()}>
            <Button
              aria-label={props.words.send}
              class={cn("shrink-0 p-0", props.picture ? "size-12" : "size-11")}
              // The press keeps the field's focus, so the keyboard stays for the next message.
              onMouseDown={(event) => { if (document.activeElement === field) event.preventDefault(); }}
              type="submit"
            >
              <IconArrowUp class="size-5" />
            </Button>
          </Show>
        </div>
        <Show when={problem()}>
          {(kind) => (
            <p id="live-chat-problem" role="alert" class="text-sm leading-5 text-destructive-text">
              {kind() === "failed" ? props.words.failed : props.words.tooFast}
            </p>
          )}
        </Show>
      </form>
    </Show>
  );
}

/** Beside the picture on a computer: the messages, and the field under a line. */
export function LiveChatPanel(props: {
  readonly chat: LiveChat;
  readonly view: LiveChatView;
  readonly words: LiveChatWords;
  readonly hostId?: string;
  readonly paused?: boolean;
  readonly pausedLabel?: string;
  readonly class?: string;
}) {
  return (
    <section
      aria-label={props.words.chat}
      class={cn("flex shrink-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-border-soft bg-card text-card-foreground", props.class)}
      data-live-chat
    >
      {/* The first messages stand at the field, and the rest push them up. */}
      <div class="flex min-h-0 flex-1 flex-col justify-end">
        <LiveChatMessages chat={props.chat} class="p-4" hostId={props.hostId} picture={false} view={props.view} words={props.words} />
      </div>
      <div class="border-t border-border-soft p-3">
        <Show when={!props.paused} fallback={
          <p class="py-1 text-center text-sm font-medium text-muted-foreground">{props.pausedLabel}</p>
        }>
          <LiveChatField chat={props.chat} picture={false} view={props.view} words={props.words} />
        </Show>
      </div>
    </section>
  );
}
