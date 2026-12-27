import { createSignal, onCleanup, Show } from "solid-js";
import { buttonVariants } from "../design-system.ts";
import type { LocaleCode } from "../locale.ts";
import { mediaClient, MediaHttpError } from "../media/client.ts";
import { isAccountRestricted } from "./account-restricted.ts";

const words = {
  en: {
    check: "Check recording", retry: "Try again", busy: "Checking…", queued: "Trying again.",
    waiting: "Waiting for your profile…",
    gone: "This recording is unavailable.", unknown: "Couldn’t confirm. Check again.",
  },
  ar: {
    check: "تحقّق من التسجيل", retry: "حاول مجددًا", busy: "جارٍ التحقّق…", queued: "نعيد المحاولة.",
    waiting: "بانتظار ملفك الشخصي…",
    gone: "هذا التسجيل غير متاح.", unknown: "تعذّر التأكيد. تحقّق مجددًا.",
  },
};

/** The composer can already hold another draft. Only ask about this upload,
 * then retry it on a separate press. Never reserve, upload or release a file. */
export function FailedRecording(props: {
  id: string;
  until: number;
  locale: LocaleCode;
  account?: () => string | undefined;
  csrf?: () => string;
}) {
  const text = words[props.locale];
  const [state, setState] = createSignal<keyof typeof text>("check", { ownedWrite: true });
  const stop = new AbortController();
  onCleanup(() => stop.abort());
  let checked: string | undefined;
  const act = async () => {
    const retry = state() === "retry";
    if (state() === "busy" || isAccountRestricted()) return;
    const account = props.account?.(), csrf = props.csrf;
    if (Date.now() >= props.until) return setState("gone");
    // The session can open Notifications before the owner profile arrives.
    if (!account || !csrf || !csrf()) return setState("check");
    if (retry && account !== checked) return setState("gone");
    setState("busy");
    try {
      const client = mediaClient(csrf);
      const status = await (retry ? client.retry : client.status)(props.id, account, stop.signal);
      if (stop.signal.aborted) return;
      if (account !== props.account?.() || status.id !== props.id || status.purpose !== "public-feed")
        return setState("gone");
      if (["queued", "processing"].includes(status.state)) return setState("queued");
      if (status.state !== "failed" || !status.canRetry || status.error === "media_source_missing" ||
        Date.now() >= props.until || !(status.expiresAt > Date.now())) return setState("gone");
      checked = account;
      setState("retry");
    } catch (error) {
      if (!stop.signal.aborted)
        setState(error instanceof MediaHttpError && [403, 404, 410].includes(error.status) ? "gone" : "unknown");
    }
  };
  return (
    <Show when={!isAccountRestricted()}>
      <div class="ms-13 pb-3" aria-live="polite">
        <Show when={state() === "check" && props.account && !props.account()}>
          <p>{text.waiting}</p>
        </Show>
        <Show when={state() === "check" || state() === "retry" || state() === "unknown"} fallback={text[state()]}>
          <button type="button" aria-describedby={`video_failed:${props.id}`} class={buttonVariants({ variant: "secondary" })} onClick={() => void act()}>
            {text[state()]}
          </button>
        </Show>
      </div>
    </Show>
  );
}
