import { createSignal, Show } from "solid-js";
import type { Web2ActionView, Web2WizardView } from "../server/web2-setup.ts";
import type { Web2SpeechOutcome } from "../server/web2-speech-setup.ts";
import { SpeechKeySection, type SpeechKeyError, type SpeechKeyState } from "./setup/setup-pages.tsx";

/** Community ElevenLabs speech key on the storage step of the paired operator
 * setup. Only the non-secret request id is kept in sessionStorage, before the
 * key is sent, so an interrupted save is checked without entering the key
 * again. The key is optional: a failure here stays in this section, and
 * setup continues with storage. */
const PENDING_KEY = "pirate.web2-speech-save-request";

export function retainPendingSpeechRequest(id: string) {
  sessionStorage.setItem(PENDING_KEY, id);
}
export function pendingSpeechRequest(): string | null {
  return sessionStorage.getItem(PENDING_KEY);
}
export function clearPendingSpeechRequest() {
  sessionStorage.removeItem(PENDING_KEY);
}

export function Web2SpeechSection(props: {
  view: () => (Web2WizardView & Partial<Web2ActionView>) | undefined;
  locked: () => boolean;
  /** Sends one speech action. Null when it did not complete; the caller has
   * already refreshed state, or ended the session if pairing ended. */
  act: (
    action: "speech-save" | "speech-check" | "speech-reconcile",
    input: Record<string, unknown>,
  ) => Promise<Web2SpeechOutcome | null>;
}) {
  const [replacing, setReplacing] = createSignal(false);
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal<SpeechKeyError>();
  const [pending, setPending] = createSignal(pendingSpeechRequest());
  const retain = (id: string) => {
    retainPendingSpeechRequest(id);
    setPending(id);
  };
  const clearPending = () => {
    clearPendingSpeechRequest();
    setPending(null);
  };

  const speech = () => props.view()?.speechCredential;
  const declined = () => speech()?.state === "saved" && speech()?.observation?.outcome === "declined";
  const state = (): SpeechKeyState => {
    if (pending()) return "interrupted";
    if (replacing()) return "replace";
    if (speech()?.state !== "saved" || declined()) return "entry";
    return "saved";
  };
  const shown = () => error() ?? (state() === "entry" && declined() ? "revoked" : undefined);

  function requestId(): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function save() {
    setError(undefined);
    const apiKey = value().trim();
    if (!apiKey) return setError("empty");
    const id = requestId();
    retain(id);
    const current = speech();
    const baseGeneration = current?.state === "saved" ? (current.generation ?? null) : null;
    setValue("");
    const outcome = await props.act("speech-save", { apiKey, requestId: id, baseGeneration });
    // Unknown result: the retained id stays, so Check finds out whether it landed.
    if (!outcome) return setError("unreachable");
    clearPending();
    if (outcome.state === "saved") setReplacing(false);
    else setError(outcome.state === "declined" ? "declined" : "unchecked");
  }

  async function check() {
    setError(undefined);
    const id = pending();
    if (id) {
      const outcome = await props.act("speech-reconcile", { requestId: id });
      if (!outcome) return setError("unreachable");
      if (outcome.state !== "saved") return setError("not-saved");
      clearPending();
      setReplacing(false);
      return;
    }
    const outcome = await props.act("speech-check", {});
    if (!outcome) return setError("unreachable");
    // A declined key shows through the saved observation as "revoked".
    if (outcome.state === "unavailable") setError("check-failed");
  }

  return (
    <Show when={speech()}>
      <SpeechKeySection
        busy={props.locked()}
        error={shown()}
        onCancel={() => {
          // An abandoned draft is dropped, not kept for the next Replace.
          setValue("");
          setError(undefined);
          if (pending()) clearPending();
          else setReplacing(false);
        }}
        onCheck={() => void check()}
        onInput={(next) => {
          setValue(next);
          setError(undefined);
        }}
        onReplace={() => {
          setValue("");
          setError(undefined);
          setReplacing(true);
        }}
        onSave={() => void save()}
        state={state()}
        value={value()}
      />
    </Show>
  );
}
