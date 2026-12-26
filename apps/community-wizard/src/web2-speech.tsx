/** The community's ElevenLabs key: a required setup step, and a replacement
 * from the finish page. The browser keeps only the non-secret request id of a
 * save, in session storage and from before it is sent, so a refresh can ask
 * what happened to that save without the key being kept or entered again. */
import { createSignal } from "solid-js";
import type { Web2SpeechCredentialView, Web2SpeechOutcome } from "../server/web2-speech-setup.ts";
import type { SaveRefusal } from "./setup/save-refusal.ts";
import {
  checksSavedSpeechFirst,
  confirmsSpeechSave,
  opensSpeechFirst,
  speechShownError,
  type SpeechPageError,
} from "./setup/speech-step.ts";

const PENDING_KEY = "pirate.web2-speech-save-request";
/** The pending request the operator left for the finish page. It is still
 * unanswered, but a reload no longer opens it first. */
const LEFT_KEY = "pirate.web2-speech-left-request";

type SpeechAction = "speech-save" | "speech-check" | "speech-reconcile";

export interface SpeechKeyPorts {
  /** The key the runner keeps; null when it cannot keep one. */
  saved: () => Web2SpeechCredentialView | null | undefined;
  busy: () => boolean;
  /** The community is live, so this replaces the key from the finish page. */
  live: () => boolean;
  /** Reports a failed action before refreshing state. An ended session
   * takes precedence and is handled by the Wizard. */
  act: (
    action: SpeechAction,
    input: Record<string, unknown>,
    onFailure: (refusal: SaveRefusal | undefined) => void,
  ) => Promise<Web2SpeechOutcome | null>;
  /** The key is saved, or accepted again. */
  onDone: () => void;
  /** Keep the speech page open when a lost replacement reconciles to not-saved. */
  onStay?: () => void;
}

export function createSpeechKey(ports: SpeechKeyPorts) {
  const [key, setKey] = createSignal("");
  const [error, setError] = createSignal<SpeechPageError>();
  const [pending, setPending] = createSignal(sessionStorage.getItem(PENDING_KEY));
  const [left, setLeft] = createSignal(sessionStorage.getItem(LEFT_KEY));
  const [chosen, setChosen] = createSignal<boolean>();

  const accepted = () => {
    const saved = ports.saved();
    return (
      saved?.state === "saved" &&
      (saved.definitiveObservation?.outcome ?? saved.observation?.outcome) === "ok"
    );
  };
  const state = () => ({
    busy: ports.busy(),
    entered: Boolean(key().trim()),
    requested: pending() !== null,
    error: error(),
    saved: ports.saved(),
  });
  function clear() {
    setKey("");
    setError(undefined);
  }
  function retain(requestId: string) {
    sessionStorage.setItem(PENDING_KEY, requestId);
    setPending(requestId);
  }
  function forget() {
    sessionStorage.removeItem(PENDING_KEY);
    sessionStorage.removeItem(LEFT_KEY);
    setPending(null);
    setLeft(null);
  }
  function act(action: SpeechAction, input: Record<string, unknown>, onRefused?: (refusal: SaveRefusal) => void) {
    return ports.act(action, input, (refused) => {
      if (!refused) {
        if (action === "speech-check") setError("unreachable");
        return;
      }
      onRefused?.(refused);
      // A refused reconcile never answers the original save.
      if (action === "speech-save" && refused.settled) forget();
      setError(action === "speech-reconcile" ? { ...refused, settled: false } : refused);
    });
  }
  function finish() {
    clear();
    setChosen(false);
    ports.onDone();
  }

  return {
    value: key,
    pending,
    /** A key is saved and ElevenLabs last accepted it. */
    accepted,
    confirming: () => {
      const current = state();
      // After a refusal, label the disabled button with its next action.
      return confirmsSpeechSave({ ...current, busy: current.busy && !current.error });
    },
    error: () => speechShownError(state()),
    checkFirst: () => checksSavedSpeechFirst(state()),
    /** The finish page shows this page instead. */
    open: () =>
      ports.live() &&
      ports.saved() != null &&
      (chosen() ?? opensSpeechFirst({ live: true, pending: pending(), left: left() })),
    input(value: string) {
      setKey(value);
      setError(undefined);
    },
    clear,
    replace() {
      clear();
      setChosen(true);
    },
    /** Leaving a save does not answer it: its request is kept for the next
     * visit to the page. */
    leave() {
      const requestId = pending();
      if (requestId) {
        sessionStorage.setItem(LEFT_KEY, requestId);
        setLeft(requestId);
      }
      clear();
      setChosen(false);
    },
    async save() {
      if (ports.busy()) return;
      const entered = key().trim();
      const requestId = pending();
      const confirming = confirmsSpeechSave(state());
      const live = ports.live();
      const done = accepted() && requestId === null && !live && error() !== "not-saved" && error() !== "empty";
      const saved = ports.saved();
      setError(undefined);
      // Only an answer leaves the finish page's key page, whatever a fresh
      // state says about the saved key.
      if (live) setChosen(true);
      if (confirming) {
        const outcome = await act("speech-reconcile", { requestId: requestId! });
        if (!outcome) return;
        if (outcome.state !== "saved") ports.onStay?.();
        forget();
        if (outcome.state === "saved") finish();
        else setError("not-saved");
        return;
      }
      if (!entered) {
        if (done) finish();
        else setError("empty");
        return;
      }
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      retain(id);
      setKey("");
      const outcome = await act(
        "speech-save",
        {
          apiKey: entered,
          requestId: id,
          baseGeneration: saved?.state === "saved" ? (saved.generation ?? null) : null,
        },
        // Nothing was saved, so the key stays. Another tab's key asks for it again.
        (refused) => {
          if (refused.settled && refused.code !== "speech_credential_generation_changed") setKey(entered);
        },
      );
      if (!outcome) return;
      forget();
      if (outcome.state === "saved") return finish();
      // Nothing was saved. The key stays, to turn on what it needs or to try again.
      setKey(entered);
      if (outcome.action === "speech-save" && outcome.state === "declined")
        setError({
          declined: { reason: outcome.reason, ...(outcome.missing ? { missing: outcome.missing } : {}) },
        });
      else setError("unreachable");
    },
    async checkSaved() {
      if (ports.busy()) return;
      setError(undefined);
      if (ports.live()) setChosen(true);
      const outcome = await act("speech-check", {});
      if (outcome?.state === "ok") finish();
      // The runner keeps why ElevenLabs declined it, so a reload agrees.
      else if (outcome?.state === "unavailable") setError("unreachable");
    },
  };
}
