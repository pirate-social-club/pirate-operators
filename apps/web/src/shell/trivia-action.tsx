// Add, Refresh and Check trivia in the owner's song menu. The server owns the
// work: leaving, closing a message or reopening the menu never sends, repeats
// or stops it.
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { geniusURL } from "../../../../packages/community/trivia-jobs.ts";
import {
  Button, buttonVariants, IconX, Modal, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle, Spinner,
  TextField, TextFieldInput, TextFieldLabel,
} from "../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";
import { triviaText as t, type TriviaKey } from "./trivia-locale.ts";

export type TriviaState = "none" | "running" | "done" | "failed" | "uncertain" | "lost" | "held" | "unconfirmed";
export interface TriviaAnswer {
  status: number;
  error?: string;
  revision?: string;
  state?: TriviaState;
  linked?: boolean;
  request?: string;
  added?: number;
}
/** Rejects only when no answer came. A refusal is an answer. */
export interface SongTriviaPort {
  read(postId: string, request?: string): Promise<TriviaAnswer>;
  generate(postId: string, body: { revision: string; request: string; url?: string }): Promise<TriviaAnswer>;
}
export interface SongTriviaTarget { readonly port: SongTriviaPort; readonly postId: string }

type Known = TriviaAnswer & { revision: string; state: Exclude<TriviaState, "unconfirmed"> };
type Message = { text: string; tone: "busy" | "good" | "bad" | "plain" };
const states: readonly unknown[] = ["none", "running", "done", "failed", "uncertain", "lost", "held"];
const known = (answer: TriviaAnswer): answer is Known =>
  answer.status === 200 && typeof answer.revision === "string" && states.includes(answer.state);

const windows = {
  request: ["requestTitle", "requestText"],
  result: ["resultTitle", "resultText"],
  lost: ["uncertainTitle", "uncertainText"],
} as const satisfies Record<string, readonly [TriviaKey, TriviaKey]>;

const POLL_MS = 5000;

/** `source` must keep its identity while the owner and the song stay the same. */
export function createSongTrivia(source: () => SongTriviaTarget | undefined) {
  const [info, setInfo] = createSignal<Known>();
  const [sending, setSending] = createSignal(false);
  const [adding, setAdding] = createSignal(false);
  const [status, setStatus] = createSignal<keyof typeof windows>();
  const [checking, setChecking] = createSignal(false);
  const [message, setMessage] = createSignal<Message>();
  /** A request whose answer never came. Only reads may settle it. */
  const [open, setOpen] = createSignal<string>();
  let target: SongTriviaTarget | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turn = 0, failures = 0;
  // Only work seen under way on this page is reported when it ends.
  let watched = false;
  // Signals settle after the event, so a second tap needs a plain answer.
  let busy = false;

  function reset(next?: SongTriviaTarget) {
    turn++;
    clearTimeout(timer);
    busy = false;
    target = next;
    failures = 0;
    watched = false;
    setInfo(undefined); setSending(false); setAdding(false); setStatus(undefined);
    setChecking(false); setMessage(undefined); setOpen(undefined);
  }
  createEffect(source, next => {
    reset(next);
    if (next) void read();
  });
  onCleanup(() => { turn++; target = undefined; clearTimeout(timer); });

  function later() {
    clearTimeout(timer);
    timer = setTimeout(() => void read(), POLL_MS);
  }
  function say(key: TriviaKey, tone: Message["tone"], values?: Record<string, string>) {
    setMessage({ text: t(key, values), tone });
  }
  function report(answer: Known) {
    switch (answer.state) {
      case "done": {
        const count = answer.added;
        if (count === undefined || !Number.isSafeInteger(count) || count < 0) return setMessage(undefined);
        return count === 0 ? say("unchanged", "plain") : count === 1 ? say("oneAdded", "good") : say("added", "good", { count: String(count) });
      }
      case "failed": return say("failed", "bad");
      case "lost": setMessage(undefined); setStatus("lost"); return;
      case "uncertain": case "held": return say("resultTitle", "plain");
      default: setMessage(undefined);
    }
  }
  function apply(answer: Known) {
    failures = 0;
    setInfo(answer);
    if (answer.state === "running") {
      setAdding(false);
      setStatus(undefined);
      // A message closed by the reader stays closed until the work ends.
      if (!watched) say("generatingNow", "busy");
      watched = true;
      later();
    } else if (watched) {
      watched = false;
      report(answer);
    }
  }
  /** False once the answer ends what this page may do. */
  function allowed(answer: TriviaAnswer) {
    if (answer.status !== 401 && answer.status !== 403 && answer.status !== 404) return true;
    reset();
    return false;
  }
  async function read() {
    const owner = target, mine = ++turn;
    if (!owner) return;
    clearTimeout(timer);
    try {
      const answer = await owner.port.read(owner.postId);
      if (mine !== turn || !allowed(answer)) return;
      if (known(answer)) return apply(answer);
    } catch { /* Read again below. */ }
    if (mine === turn && (watched || ++failures < 3)) later();
  }

  async function generate(url?: string) {
    const owner = target, current = info();
    if (!owner || !current || busy || open() || !startable(current)) return;
    const request = crypto.randomUUID().replaceAll("-", "");
    const mine = ++turn;
    busy = true;
    clearTimeout(timer);
    setAdding(false); setStatus(undefined); setMessage(undefined);
    setSending(true);
    let answer: TriviaAnswer | undefined;
    try {
      answer = await owner.port.generate(owner.postId, { revision: current.revision, request, ...(url ? { url } : {}) });
    } catch { /* Unknown whether it arrived. */ }
    if (mine !== turn) return;
    busy = false;
    setSending(false);
    if (answer && !allowed(answer)) return;
    if (answer && known(answer)) {
      // This page started it, so even work that has already ended is reported.
      if (answer.state !== "running") watched = true;
      return apply(answer);
    }
    if (answer && answer.status >= 400 && answer.status < 500) {
      say(answer.error === "trivia_daily_limit" ? "budget" : "notStarted", "bad");
      return void read();
    }
    setOpen(request);
    say("requestTitle", "plain");
  }

  /** Reads only. It never sends the request again. */
  async function check() {
    const owner = target, request = open();
    if (!owner || busy || !status() || status() === "lost") return;
    const mine = ++turn;
    busy = true;
    clearTimeout(timer);
    setChecking(true);
    try {
      const answer = await owner.port.read(owner.postId, request);
      if (mine !== turn || !allowed(answer)) return;
      if (request && answer.status === 200 && answer.state === "unconfirmed") {
        // The server never got it, so nothing started and nothing was paid.
        busy = false;
        setChecking(false); setOpen(undefined); setStatus(undefined);
        say("notStarted", "bad");
        return void read();
      }
      if (!known(answer)) return;
      setOpen(undefined);
      if (answer.state === "uncertain" || answer.state === "held") {
        setInfo(answer);
        setStatus("result");
        return;
      }
      setStatus(undefined);
      if (answer.state !== "running") watched = true;
      apply(answer);
    } catch {
      // A lost read says nothing about the request.
    } finally {
      if (mine === turn) { busy = false; setChecking(false); }
    }
  }

  function menu(): ContentAction[] {
    const current = info();
    if (!source() || !current) return [];
    if (sending() || current.state === "running") return [{ label: t("generating"), busy: true, run() {} }];
    if (open() || !startable(current))
      return [{ label: t("check"), run() { setMessage(undefined); setStatus(open() ? "request" : "result"); } }];
    return [{
      label: t(current.linked ? "refresh" : "add"),
      run() {
        if (current.linked) void generate();
        else { setMessage(undefined); setAdding(true); }
      },
    }];
  }
  return {
    menu, adding, status, checking, message, generate, check,
    closeForm: () => setAdding(false),
    closeStatus() {
      if (checking()) { turn++; busy = false; setChecking(false); }
      setStatus(undefined);
    },
    dismiss: () => setMessage(undefined),
  };
}
const startable = (answer: Known) =>
  answer.state === "none" || answer.state === "done" || answer.state === "failed" || answer.state === "lost";

export type SongTrivia = ReturnType<typeof createSongTrivia>;

export function TriviaWindows(props: { trivia: SongTrivia }) {
  const ui = props.trivia;
  const attrs = liveStatusLocale() === "ar" ? liveStatusLocaleAttrs("ar") : {};
  return <>
    <Show when={ui.adding()}><AddTrivia trivia={ui} attrs={attrs} /></Show>
    <Show when={ui.status()}>{kind =>
      <Modal open onOpenChange={visible => { if (!visible) ui.closeStatus(); }}>
        <ModalContent mobileSide="bottom" {...attrs}>
          <div aria-live="polite" aria-atomic="true">
            <ModalHeader>
              <ModalTitle>{t(windows[kind()][0])}</ModalTitle>
              <ModalDescription>{t(windows[kind()][1])}</ModalDescription>
            </ModalHeader>
          </div>
          <ModalFooter>
            <Show when={kind() === "lost"} fallback={
              <Button loading={ui.checking()} onClick={() => void ui.check()}>{t("checkStatus")}</Button>
            }>
              <a class={buttonVariants({ class: "h-auto min-h-11 whitespace-normal text-center" })} href="https://openrouter.ai/activity" target="_blank" rel="noopener noreferrer">
                {t("usage")}
              </a>
            </Show>
          </ModalFooter>
        </ModalContent>
      </Modal>
    }</Show>
    <Show when={ui.message()}>{info =>
      <div {...attrs} class="fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+5.25rem)] md:bottom-4 z-40 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-border-soft bg-card p-4 shadow-lg">
        <Show when={info().tone === "busy"} fallback={
          <span aria-hidden="true" class={"size-2 shrink-0 rounded-full " +
            (info().tone === "bad" ? "bg-destructive" : info().tone === "good" ? "bg-success" : "bg-muted-foreground")} />
        }><Spinner decorative class="size-5 shrink-0 text-muted-foreground" /></Show>
        <span class="min-w-0 flex-1 break-words font-semibold" role="status">{info().text}</span>
        <button type="button" aria-label={t("dismiss")} onClick={ui.dismiss}
          class="-m-2 grid size-10 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted focus-visible:ring-2"><IconX class="size-4" /></button>
      </div>
    }</Show>
  </>;
}

function AddTrivia(props: { trivia: SongTrivia; attrs: object }) {
  const [value, setValue] = createSignal("");
  const [left, setLeft] = createSignal(false);
  const wrong = () => left() && !!value().trim() && !geniusURL(value());
  return <Modal open onOpenChange={visible => { if (!visible) props.trivia.closeForm(); }}>
    <ModalContent mobileSide="bottom" {...props.attrs}>
      <form class="contents" onFocusOut={() => setLeft(true)} onSubmit={event => {
        event.preventDefault();
        const url = geniusURL(value());
        if (url) void props.trivia.generate(url);
      }}>
        <ModalHeader><ModalTitle>{t("add")}</ModalTitle></ModalHeader>
        <TextField validationState={wrong() ? "invalid" : undefined} value={value()} onChange={next => { setLeft(false); setValue(next); }}>
          <TextFieldLabel>{t("url")}</TextFieldLabel>
          <TextFieldInput inputmode="url" autocomplete="off" maxlength={1024} />
          <Show when={wrong()}><p role="alert" class="text-sm text-destructive-text">{t("urlWrong")}</p></Show>
        </TextField>
        <ModalFooter><Button type="submit" disabled={!geniusURL(value())}>{t("generate")}</Button></ModalFooter>
      </form>
    </ModalContent>
  </Modal>;
}
