import { createSignal, onCleanup, Show } from "solid-js";
import {
  Button, buttonVariants, Modal, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle,
} from "../design-system.ts";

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
