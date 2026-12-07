import { createSignal, Match, Show, Switch } from "solid-js";
import type {
  Web2ActionView,
  Web2WizardView,
} from "../server/web2-setup.ts";
import type { Web2SpeechOutcome } from "../server/web2-speech-setup.ts";

/** Community ElevenLabs speech key section of the paired operator setup.
 * Retains only the non-secret request id in sessionStorage before submit so
 * an interrupted save reconciles without re-entering the API key. */
const PENDING_KEY = "pirate.web2-speech-save-request";

type Step = "entry" | "replace" | "revoked" | "interrupted" | "saved";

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
  act: (
    action: "speech-save" | "speech-check" | "speech-reconcile",
    input: Record<string, unknown>,
  ) => Promise<Web2SpeechOutcome | null>;
}) {
  const [replacing, setReplacing] = createSignal(false);
  const [entryError, setEntryError] = createSignal("");
  const [stillMissing, setStillMissing] = createSignal(false);
  const [pending, setPending] = createSignal<string | null>(
    pendingSpeechRequest(),
  );
  const retain = (id: string) => {
    retainPendingSpeechRequest(id);
    setPending(id);
  };
  const clearPending = () => {
    clearPendingSpeechRequest();
    setPending(null);
  };
  let input: HTMLInputElement | undefined;

  const speech = () => props.view()?.speechCredential;
  const step = (): Step => {
    if (pending()) return "interrupted";
    if (replacing()) return "replace";
    const state = speech();
    if (!state || state.state === "empty") return "entry";
    if (state.observation?.outcome === "declined") return "revoked";
    return "saved";
  };

  function requestId(): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    setEntryError("");
    setStillMissing(false);
    const current = step();
    if (current === "interrupted") {
      const id = pending();
      if (!id) return;
      const outcome = await props.act("speech-reconcile", { requestId: id });
      if (!outcome) return;
      if (outcome.state === "saved") {
        clearPending();
        setReplacing(false);
      } else {
        setStillMissing(true);
      }
      return;
    }
    if (!input) return;
    const apiKey = input.value.trim();
    if (!apiKey) {
      input.setCustomValidity("Enter your ElevenLabs API key.");
      input.reportValidity();
      return;
    }
    input.setCustomValidity("");
    const id = requestId();
    retain(id);
    const baseGeneration =
      speech()?.state === "saved" ? (speech()?.generation ?? null) : null;
    input.value = "";
    const outcome = await props.act("speech-save", {
      apiKey,
      requestId: id,
      baseGeneration,
    });
    if (!outcome) return;
    if (outcome.state === "saved") {
      clearPending();
      setReplacing(false);
      return;
    }
    clearPending();
    setEntryError(
      outcome.state === "declined"
        ? "ElevenLabs declined this API key. Check that the key is active."
        : "We could not verify this API key. Your entry was not saved.",
    );
  }

  return (
    <Show when={speech() !== null && speech() !== undefined}>
      <section class="media-storage" aria-label="Speech provider">
        <h2>Connect ElevenLabs speech key</h2>
        <p>
          Supply your community ElevenLabs API key for Study spoken answers,
          song lyric alignment, and live Karaoke transcription.
        </p>
        <Switch>
          <Match when={step() === "interrupted"}>
            <form onSubmit={(e) => void submit(e)}>
              <p>
                The previous ElevenLabs key save did not finish cleanly. Check
                whether it landed before entering the key again.
              </p>
              <Show when={stillMissing()}>
                <p role="alert">
                  No saved generation matched that request. You can check again
                  or enter the key again.
                </p>
              </Show>
              <button type="submit" disabled={props.locked()}>
                Check saved key
              </button>
              <button
                type="button"
                disabled={props.locked()}
                onClick={() => {
                  clearPending();
                  setStillMissing(false);
                }}
              >
                Enter key again
              </button>
            </form>
          </Match>
          <Match when={step() === "saved"}>
            <div>
              <p data-testid="speech-credential-status">
                ElevenLabs API key saved (generation {speech()!.generation}).
              </p>
              <button
                type="button"
                disabled={props.locked()}
                onClick={() => void props.act("speech-check", {})}
              >
                Verify key
              </button>
              <button
                type="button"
                disabled={props.locked()}
                onClick={() => {
                  setEntryError("");
                  setReplacing(true);
                }}
              >
                Replace key
              </button>
            </div>
          </Match>
          <Match when={step() === "revoked"}>
            <form onSubmit={(e) => void submit(e)}>
              <p role="alert">
                The stored ElevenLabs API key (generation{" "}
                {speech()!.generation}) was declined on verification. Enter a
                replacement key.
              </p>
              <label for="web2-elevenlabs-key">ElevenLabs API key</label>
              <input
                id="web2-elevenlabs-key"
                ref={input}
                type="password"
                autocomplete="off"
                disabled={props.locked()}
              />
              <Show when={entryError()}>
                <p role="alert">{entryError()}</p>
              </Show>
              <button type="submit" disabled={props.locked()}>
                Verify and replace key
              </button>
            </form>
          </Match>
          <Match when={step() === "entry" || step() === "replace"}>
            <form onSubmit={(e) => void submit(e)}>
              <label for="web2-elevenlabs-key">ElevenLabs API key</label>
              <input
                id="web2-elevenlabs-key"
                ref={input}
                type="password"
                autocomplete="off"
                disabled={props.locked()}
              />
              <Show when={entryError()}>
                <p role="alert">{entryError()}</p>
              </Show>
              <button type="submit" disabled={props.locked()}>
                {step() === "replace"
                  ? "Verify and replace key"
                  : "Verify and save key"}
              </button>
              <Show when={step() === "replace"}>
                <button
                  type="button"
                  disabled={props.locked()}
                  onClick={() => {
                    setEntryError("");
                    setReplacing(false);
                  }}
                >
                  Cancel
                </button>
              </Show>
            </form>
          </Match>
        </Switch>
      </section>
    </Show>
  );
}
