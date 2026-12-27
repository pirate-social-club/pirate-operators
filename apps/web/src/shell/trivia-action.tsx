import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { geniusURL, type OwnerTrivia, type TriviaStatus } from "../../../../packages/community/trivia-jobs.ts";
import {
  Button, buttonVariants, IconX, Modal, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle, Spinner,
  TextField, TextFieldInput, TextFieldLabel,
} from "../design-system.ts";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";

// A page owns only a subscription. Leaving, closing a message or reopening
// the menu must not cancel or submit the underlying job.
export function watchTrivia(source: () => OwnerTrivia | undefined) {
  const [snapshot, setSnapshot] = createSignal<{ owner: OwnerTrivia; status: TriviaStatus }>();
  const [dialog, setDialog] = createSignal<OwnerTrivia>();
  const [message, setMessage] = createSignal<TriviaStatus>();
  createEffect(source, owner => {
    setDialog(undefined);
    setMessage(undefined);
    if (!owner) { setSnapshot(undefined); return; }
    let live = true;
    const read = (first = false) => {
      if (!live || source() !== owner) return;
      const status = owner.read();
      setSnapshot({ owner, status });
      if (status.state === "idle") setMessage(undefined);
      if (status.state === "running") setDialog(undefined);
      if (status.state === "running" || (!first && status.state !== "idle")) setMessage(status);
    };
    const unsubscribe = owner.subscribe(() => read());
    read(true);
    return () => { live = false; unsubscribe(); };
  });
  const current = () => {
    const state = snapshot();
    return state && source() === state.owner ? state : undefined;
  };
  function menu(): ContentAction[] {
    const state = current();
    if (!state) return [];
    const { status, owner } = state;
    const busy = status.state === "running";
    return [{
      label: busy ? "Generating trivia…" : status.linked ? "Refresh trivia" : "Add trivia",
      busy,
      run() {
        if (current() !== state || busy || owner.read().state === "running") return;
        if (status.linked) owner.generate();
        else setDialog(owner);
      },
    }];
  }
  return {
    menu,
    dialog: () => current()?.owner === dialog() && dialog(),
    close: () => setDialog(undefined),
    message: () => current() && message(),
    dismiss: () => setMessage(undefined),
  };
}

function words(info: TriviaStatus) {
  if (info.state === "running") return "Generating trivia";
  if (info.state === "failed") return "Couldn’t generate trivia. Try again.";
  if (info.state === "added") return !info.count ? "Trivia added" : info.count === 1 ? "1 question added" : info.count + " questions added";
  return "No new annotations";
}

export function TriviaAction(props: { binding: ReturnType<typeof watchTrivia> }) {
  const ui = props.binding;
  return <>
    <Show when={ui.dialog()} keyed>
      {owner => {
        const [value, setValue] = createSignal("");
        const [touched, setTouched] = createSignal(false);
        const invalid = () => touched() && !!value().trim() && !geniusURL(value());
        function submit(event: SubmitEvent) {
          event.preventDefault();
          const url = geniusURL(value());
          if (!url || ui.dialog() !== owner || owner.read().state === "running") return;
          ui.close();
          owner.generate(url);
        }
        return <Modal open onOpenChange={open => { if (!open) ui.close(); }}>
          <ModalContent>
            <form class="contents" onSubmit={submit} onFocusOut={() => setTouched(true)}>
              <ModalHeader><ModalTitle>Add trivia</ModalTitle></ModalHeader>
              <TextField value={value()} onChange={setValue}>
                <TextFieldLabel>Genius.com URL</TextFieldLabel>
                <TextFieldInput inputmode="url" autocomplete="off" maxlength={1024} />
                <Show when={invalid()}><p role="alert">Use the URL of one song on Genius.com.</p></Show>
              </TextField>
              <ModalFooter><Button type="submit" disabled={!geniusURL(value())}>Generate</Button></ModalFooter>
            </form>
          </ModalContent>
        </Modal>;
      }}
    </Show>
    <Show when={ui.message()}>
      {info => (
        <div class="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-border-soft bg-card p-4 shadow-lg">
          <Show when={info().state === "running"} fallback={
            <span aria-hidden="true" class={"size-2 rounded-full " + (info().state === "failed" ? "bg-destructive" : info().state === "added" ? "bg-success" : "bg-muted-foreground")} />
          }>
            <Spinner decorative class="size-5 shrink-0 text-muted-foreground" />
          </Show>
          <span class="min-w-0 flex-1 break-words font-semibold" role="status">{words(info())}</span>
          <button type="button" class="-m-2 grid size-10 place-items-center rounded-full text-muted-foreground hover:bg-muted focus-visible:ring-2"
            aria-label="Dismiss trivia message" onClick={ui.dismiss}><IconX class="size-4" /></button>
        </div>
      )}
    </Show>
  </>;
}

// A status window can only inspect the original request. It has no generation capability.
const statusCopy = {
  request: ["Trivia may not have started", "No confirmation yet. Checking won’t send it again."],
  result: ["Trivia may not have finished", "The result wasn’t confirmed. Credit may have been used."],
  uncertain: ["No new questions added", "No answer from OpenRouter was saved. Credit may have been used."],
} as const;

type Receipt = { op: "receipt"; revision: string; request: string };
export interface PendingCheck {
  readonly viewer: string;
  readonly post: string;
  readonly revision: string;
  readonly request?: string;
  readonly kind: "request" | "result";
  readonly notify?: boolean;
  readonly uncertain?: boolean;
  read(post: string, receipt?: Receipt): Promise<unknown>;
}

// Bind once per owner and post revision. Closing invalidates any outstanding read.
export function createTriviaReceipt(owner: PendingCheck, current: () => boolean) {
  const { post, request, revision } = owner;
  const [access, setAccess] = createSignal(true);
  const [open, setOpen] = createSignal(false);
  const [checking, setChecking] = createSignal(false);
  const initial = owner.uncertain ? "uncertain" : owner.kind;
  const [kind, setKind] = createSignal<keyof typeof statusCopy>(initial);
  const [phase, setPhase] = createSignal<"held" | "running" | "done" | "failed">("held");
  const [message, setMessage] = createSignal<string>(owner.notify ? statusCopy[initial][0] : "");
  let token = 0, reading = false;
  let opaque = !request || !/^[0-9a-f]{32}$/.test(request) || !/^[0-9a-f]{64}$/.test(revision);
  onCleanup(() => { token++; });
  function close() {
    token++;
    reading = false;
    setOpen(false);
    setChecking(false);
  }
  function settle(state: "running" | "done" | "failed", message: string) {
    close();
    setPhase(state);
    setMessage(message);
  }
  async function check() {
    if (!open() || kind() === "uncertain" || reading || !access() || !current()) return;
    reading = true;
    const turn = ++token;
    const active = () => turn === token && current();
    setChecking(true);
    try {
      const exact = !opaque && request;
      let result = exact ? await owner.read(post, { op: "receipt", revision, request: exact }) : await owner.read(post);
      if (!active() || !record(result)) return;
      // A stale revision and loss of access both return 403. One inspection
      // can distinguish them without asking for a different owner's ID.
      if (exact && result.status === 403) {
        result = await owner.read(post);
        if (!active() || !record(result)) return;
        // Even a plain "none" on a newer revision permanently retires
        // the old request ID here. It does not prove the old job failed.
        opaque = result.status === 200 && result.revision !== revision;
        if (result.status === 200 && !opaque) return;
      }
      if (result.status === 403 || result.status === 401) {
        close();
        setAccess(false);
        setMessage("");
        return;
      }
      if (result.status !== 200) return;
      if (opaque) {
        const unadmitted = result.state === "held" && typeof result.hold === "string" && /^[a-f0-9]{64}$/.test(result.hold);
        if (!unadmitted) setKind("result");
        return;
      }
      if (result.request !== request || result.revision !== revision) return;
      switch (result.state) {
        case "uncertain": setKind("uncertain"); return;
        case "running": return settle("running", "Generating trivia");
        case "failed": return settle("failed", "Couldn’t generate trivia. Try again.");
        case "done": {
          const count = result.added;
          if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
          return settle("done", count === 0 ? "No new annotations" : count === 1 ? "1 question added" : count + " questions added");
        }
      }
    } catch {
      // A lost read says nothing about the earlier submission.
    } finally {
      if (active()) { reading = false; setChecking(false); }
    }
  }
  return {
    access, phase, message, open, checking, kind, close, check,
    dismiss: () => setMessage(""),
    show() {
      if (!current() || !access() || phase() !== "held") return;
      setMessage("");
      setOpen(true);
    },
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function TriviaStatusDialog(props: { receipt: ReturnType<typeof createTriviaReceipt> }) {
  const ui = props.receipt;
  return <Show when={ui.open()}>
    <Modal open onOpenChange={visible => { if (!visible) ui.close(); }}>
      <ModalContent mobileSide="bottom">
        <div aria-live="polite" aria-atomic="true">
          <ModalHeader>
            <ModalTitle>{statusCopy[ui.kind()][0]}</ModalTitle>
            <ModalDescription>{statusCopy[ui.kind()][1]}</ModalDescription>
          </ModalHeader>
        </div>
        <ModalFooter>
          <Show when={ui.kind() === "uncertain"} fallback={
            <Button loading={ui.checking()} onClick={() => void ui.check()}>Check status</Button>
          }>
            <a class={buttonVariants({ class: "h-auto min-h-11 whitespace-normal text-center" })} href="https://openrouter.ai/activity" target="_blank" rel="noopener noreferrer">
              See usage on OpenRouter
            </a>
          </Show>
        </ModalFooter>
      </ModalContent>
    </Modal>
  </Show>;
}
