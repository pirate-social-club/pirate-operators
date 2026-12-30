import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { buttonVariants } from "../design-system.ts";
import type { LocaleCode } from "../locale.ts";
import { mediaClient, mediaErrorText, MediaHttpError } from "../media/client.ts";
import { createBrowserMediaStorage } from "../media/community-browser-storage.ts";
import { isAccountRestricted } from "./account-restricted.ts";

const words = {
  en: {
    access: "Check access", check: "Check recording", retry: "Try again", busy: "Checking…", queued: "Trying again.",
    waiting: "Waiting for your profile…",
    gone: "This recording is unavailable.", unknown: "Couldn’t confirm. Check again.",
  },
  ar: {
    access: "تحقّق من الصلاحية", check: "تحقّق من التسجيل", retry: "حاول مجددًا", busy: "جارٍ التحقّق…", queued: "نعيد المحاولة.",
    waiting: "بانتظار ملفك الشخصي…",
    gone: "هذا التسجيل غير متاح.", unknown: "تعذّر التأكيد. تحقّق مجددًا.",
  },
};

/** The composer can already hold another draft. Only ask about this upload,
 * then retry it on a separate press. Never reserve, upload or release a file. */
export function FailedRecording(props: {
  communityId: string;
  authorId: string;
  id: string;
  until: number;
  locale: LocaleCode;
  account?: () => string | undefined;
  csrf?: () => string;
  refreshAccount?: () => Promise<void>;
}) {
  const text = words[props.locale];
  const [state, setState] = createSignal<keyof typeof text>("check", { ownedWrite: true });
  const [notice, setNotice] = createSignal<string | undefined>(undefined, { ownedWrite: true });
  const stop = new AbortController();
  onCleanup(() => stop.abort());
  let checked: { account: string; expiresAt: number } | undefined;
  // Another notice can discover a block and clear it again while this
  // recording is still waiting for a status reply.
  let restrictions = 0;
  createEffect(isAccountRestricted, (blocked) => {
    if (!blocked) return;
    restrictions++;
    checked = undefined;
    setNotice(undefined);
    setState(current => current === "retry" ? "check" : current);
  });
  const checkAccess = async () => {
    checked = undefined;
    setNotice(undefined);
    setState("busy");
    await props.refreshAccount?.();
    if (!stop.signal.aborted) setState(Date.now() >= props.until ? "gone" : "check");
  };
  const act = async () => {
    const retry = state() === "retry";
    if (state() === "busy") return;
    setNotice(undefined);
    const account = props.account?.(), csrf = props.csrf;
    if (Date.now() >= props.until) return setState("gone");
    if (isAccountRestricted()) return checkAccess();
    // The session can open Notifications before the owner profile arrives.
    // Keep the button in place while waiting for the account.
    if (!account || !csrf || !csrf()) {
      checked = undefined;
      setState("check");
      if (!account) void props.refreshAccount?.();
      return;
    }
    if (!props.communityId || !props.authorId) return setState("unknown");
    if (retry && account !== checked?.account) return setState("gone");
    setState("busy");
    try {
      const client = mediaClient(csrf), before = restrictions;
      const read = retry ? undefined : await client.status(props.id, account, stop.signal);
      if (stop.signal.aborted) return;
      const storage = createBrowserMediaStorage({
        communityId: props.communityId, accountId: account, signal: stop.signal,
      });
      // A failed poll cannot settle a lost retry. Check again on the second
      // press, keeping the composer's lock through dispatch across tabs.
      const status = await storage.exclusive(async () => {
        const copy = await storage.load();
        const held = (await storage.held?.()) ?? [];
        if (copy && !copy.status?.id) return;
        if (copy?.status?.id === props.id && (
          copy.authorId !== props.authorId || copy.missing || copy.pending !== null ||
          copy.status.state === "ready" || copy.status.error === "media_source_missing"
        )) return;
        if (held.some((entry) => !entry.status?.id || entry.status.id === props.id)) return;
        if (!retry) return read;
        if (stop.signal.aborted || before !== restrictions || isAccountRestricted() ||
          account !== props.account?.() || !checked || account !== checked.account || !csrf() ||
          Date.now() >= props.until || Date.now() >= checked.expiresAt) return;
        return client.retry(props.id, account, stop.signal);
      });
      if (stop.signal.aborted) return;
      if (!status) return setState("unknown");
      if (account !== props.account?.() || status.id !== props.id || status.purpose !== "public-feed")
        return setState("gone");
      if (["queued", "processing"].includes(status.state)) return setState("queued");
      if (status.state !== "failed" || !status.canRetry || status.error === "media_source_missing" ||
        Date.now() >= props.until || !(status.expiresAt > Date.now())) return setState("gone");
      if (before !== restrictions || isAccountRestricted()) return setState("check");
      checked = { account, expiresAt: status.expiresAt };
      setState("retry");
    } catch (error) {
      if (stop.signal.aborted) return;
      if (error instanceof MediaHttpError && error.status === 403 &&
        (error.code === "account_blocked" || error.code === "media_account_inactive")) {
        // Recheck access only. A refused retry always needs another status
        // read and another press, even when the block has already ended.
        return checkAccess();
      }
      if (error instanceof MediaHttpError && error.status === 429) {
        checked = undefined;
        setNotice(mediaErrorText(error.code));
        return setState("check");
      }
      setState(error instanceof MediaHttpError && [403, 404, 410].includes(error.status) ? "gone" : "unknown");
    }
  };
  return (
    <Show when={!isAccountRestricted() || !!props.refreshAccount}>
      <div class="ms-13 pb-3" aria-live="polite">
        <Show when={!isAccountRestricted() && state() === "check" && props.account && !props.account()}>
          <p>{text.waiting}</p>
        </Show>
        <Show when={!isAccountRestricted() && notice()}>
          <p>{notice()}</p>
        </Show>
        <Show when={state() === "check" || state() === "retry" || state() === "unknown"} fallback={text[state()]}>
          <button type="button" aria-describedby={`video_failed:${props.id}`} class={buttonVariants({ variant: "secondary" })} onClick={() => void act()}>
            {isAccountRestricted() ? text.access : text[state()]}
          </button>
        </Show>
      </div>
    </Show>
  );
}
