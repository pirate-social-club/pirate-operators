// Isolated receipt preview. Only the inspector and the exact receipt read are
// available here. Closing, saving a link and checking cannot admit a job.
import { createSignal, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { geniusURL } from "../../../packages/community/trivia-jobs.ts";
import {
  Button, IconX, Modal, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle, Spinner,
} from "../src/design-system.ts";
import type { ContentAction } from "../src/shell/reference/content-overflow-menu.tsx";
import { SongDetailScreen } from "../src/shell/song-detail-screen.tsx";

export const harborArt = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="#1b2a4a"/><stop offset="1" stop-color="#d98a5b"/></linearGradient><linearGradient id="w" x2="0" y2="1"><stop stop-color="#8a5a4a"/><stop offset="1" stop-color="#0d1830"/></linearGradient></defs><path fill="url(#s)" d="M0 0h96v54H0z"/><path fill="url(#w)" d="M0 54h96v42H0z"/><path fill="#0d1526" d="M0 46h30l4 8H0zM66 40h6v14h-6zM62 54h34v-6H70z"/><circle cx="69" cy="36" r="5" fill="#ffd98a"/><path fill="#ffd98a" opacity=".75" d="M66 58h6v5h-6zM64 66h10v4H64zM67 74h5v4h-5z"/></svg>`);

const words = {
  request: ["Request not confirmed", "We don’t know yet if it went through."],
  result: ["Result not confirmed", "This may have used OpenRouter credit."],
} as const;
type Kind = keyof typeof words;
type Receipt = { op: "receipt"; revision: string; request: string };
export interface PendingCheck {
  readonly viewer: string;
  readonly post: string;
  readonly revision: string;
  readonly request?: string;
  readonly kind: Kind;
  readonly notify?: boolean;
  readonly uncertain?: boolean;
  read(post: string, receipt?: Receipt): Promise<unknown>;
}

// A saved edit is a separate, in-memory draft. It cannot change the frozen
// receipt coordinates. The caller discards this adapter on a viewer change.
export function isolatedLink(current: () => PendingCheck | undefined) {
  let saved: { target: PendingCheck; url: string } | undefined;
  return {
    save(target: PendingCheck, value: string) {
      const url = geniusURL(value);
      if (!url || target !== current()) return false;
      saved = { target, url };
      return true;
    },
    value: () => saved && saved.target === current() ? saved.url : undefined,
  };
}

type Page = (menu: () => ContentAction[]) => JSX.Element;
const noop = () => {};
const base = [{ label: "Use this song", run: noop }, { label: "Public record", run: noop }];
const preview: Page = menu => <SongDetailScreen communityName="Harbor Collective"
  post={{ id: "post", kind: "song", authorHandle: "wavemaker", title: "Harbor Lights", body: "",
    readPlayback: async () => { throw Error("No media in this fixture"); } }}
  menuActions={menu()} onBack={noop} onOpenCommunity={noop} />;

export function UnconfirmedSong(props: { owner?: PendingCheck; page?: Page }) {
  const page = props.page ?? preview;
  return <Show when={props.owner} keyed fallback={page(() => base)}>
    {owner => <OwnerCheck owner={owner} page={page} current={() => props.owner === owner} />}
  </Show>;
}

function OwnerCheck(props: { owner: PendingCheck; page: Page; current: () => boolean }) {
  const owner = props.owner;
  const { post, request, revision } = owner;
  const [access, setAccess] = createSignal(true);
  const [open, setOpen] = createSignal(false);
  const [checking, setChecking] = createSignal(false);
  const initial = owner.uncertain ? "result" : owner.kind;
  const [kind, setKind] = createSignal<Kind>(initial);
  const [phase, setPhase] = createSignal<"held" | "running" | "done" | "failed">("held");
  const [message, setMessage] = createSignal<string>(owner.notify ? words[initial][0] : "");
  let token = 0, reading = false, terminal = owner.uncertain;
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
  function menu(): ContentAction[] {
    if (!access()) return base;
    const actions: ContentAction[] = [...base, { label: "Edit song", run: noop }];
    if (phase() === "held") actions.push({ label: "Check trivia", run() {
      if (props.current() && access() && phase() === "held") { setMessage(""); setOpen(true); }
    } });
    if (phase() === "running") actions.push({ label: "Generating trivia…", busy: true, run: noop });
    return [...actions, { label: "Withdraw song", run: noop }];
  }

  async function check() {
    if (!open() || reading || !access() || !props.current()) return;
    reading = true;
    const turn = ++token;
    const active = () => turn === token && props.current();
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
      if (result.status !== 200 || terminal) return;
      if (opaque) {
        const unadmitted = result.state === "held" && typeof result.hold === "string" && /^[a-f0-9]{64}$/.test(result.hold);
        if (!unadmitted) setKind("result");
        return;
      }
      if (result.request !== request || result.revision !== revision) return;
      switch (result.state) {
        case "uncertain": terminal = true; setKind("result"); return;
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
  return <>
    {props.page(menu)}
    <Show when={open()}>
      <Modal open onOpenChange={visible => { if (!visible) close(); }}>
        <ModalContent>
          <ModalHeader>
            <ModalTitle>{words[kind()][0]}</ModalTitle>
            <ModalDescription>{words[kind()][1]}</ModalDescription>
          </ModalHeader>
          <ModalFooter><Button loading={checking()} onClick={() => void check()}>Check again</Button></ModalFooter>
        </ModalContent>
      </Modal>
    </Show>
    <Show when={message()}>
      <div class="fixed inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+5.25rem)] md:bottom-4 z-40 mx-auto flex max-w-md items-center gap-3 rounded-xl border border-border-soft bg-card p-4 shadow-lg">
        <Show when={phase() === "running"} fallback={
          <span aria-hidden="true" class={"size-2 shrink-0 rounded-full " + (phase() === "failed" ? "bg-destructive" : "bg-muted-foreground")} />
        }><Spinner decorative class="size-5 shrink-0 text-muted-foreground" /></Show>
        <span class="min-w-0 flex-1 break-words font-semibold" role="status">{message()}</span>
        <button type="button" aria-label="Dismiss trivia message" onClick={() => setMessage("")}
          class="grid size-10 shrink-0 place-items-center rounded-full hover:bg-muted focus-visible:ring-2"><IconX class="size-4" /></button>
      </div>
    </Show>
  </>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
