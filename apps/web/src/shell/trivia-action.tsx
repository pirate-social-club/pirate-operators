import { createEffect, createSignal, Show } from "solid-js";
import { geniusURL, type OwnerTrivia, type TriviaStatus } from "../../../../packages/community/trivia-jobs.ts";
import {
  Button, IconX, Modal, ModalContent, ModalFooter, ModalHeader, ModalTitle, Spinner,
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
            <form class="contents" onSubmit={submit}>
              <ModalHeader><ModalTitle>Add trivia</ModalTitle></ModalHeader>
              <TextField value={value()} onChange={setValue}>
                <TextFieldLabel>Genius.com URL</TextFieldLabel>
                <TextFieldInput inputmode="url" autocomplete="off" maxlength={1024}
                  onBlur={() => setTouched(true)} aria-invalid={invalid() ? "true" : undefined} />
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
