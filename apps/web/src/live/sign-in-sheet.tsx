import { createEffect, createMemo, createSignal, Show } from "solid-js";
import { Button, Input, Modal, ModalContent, ModalDescription, ModalTitle } from "../design-system.ts";
import { StatusGlyph } from "../ui/error-state.tsx";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import { chainWaitWords } from "./chain-wait.ts";

export type SignInSheetState =
  | "account"
  | "opening"
  | "opening-slow"
  | "open-failed"
  | "working"
  | "failed"
  | "unavailable"
  | "busy"
  | "held"
  | "waiting";

const headings: Record<
  Exclude<SignInSheetState, "account" | "waiting" | "opening" | "opening-slow" | "open-failed" | "failed">,
  string
> = {
  working: "Signing in…",
  unavailable: "Can’t sign in right now",
  busy: "Couldn’t sign in",
  held: "Couldn’t sign in",
};
/** The wallet remembers an account: sign in with it, or with another. */
const choice = {
  en: { title: "Sign in", keep: "Continue", another: "Use another account" },
  ar: { title: "تسجيل الدخول", keep: "متابعة", another: "استخدام حساب آخر" },
};
const failedWords = {
  en: { title: "Couldn’t sign in", retry: "Try again" },
  ar: { title: "تعذّر تسجيل الدخول", retry: "حاول مرة أخرى" },
};
/** Reaching the wallet, and browser advice when it stalls or fails to open. */
const openingWords = {
  en: {
    title: "Signing in…",
    slow: "If sign-in doesn’t open, open this page in Safari or Chrome.",
    openFailed: "Open this page in Safari or Chrome to sign in.",
    copyLink: "Copy link",
    copied: "Copied",
    linkLabel: "Page link",
    cancel: "Cancel",
  },
  ar: {
    title: "جارٍ تسجيل الدخول…",
    slow: "إذا لم يفتح تسجيل الدخول، افتح هذه الصفحة في Safari أو Chrome.",
    openFailed: "افتح هذه الصفحة في Safari أو Chrome لتسجيل الدخول.",
    copyLink: "نسخ الرابط",
    copied: "تم النسخ",
    linkLabel: "رابط الصفحة",
    cancel: "إلغاء",
  },
};
/** Another use of the wallet has not ended, in another tab or in this one. */
const reasons: Partial<Record<SignInSheetState, string>> = {
  busy: "Your wallet is busy in another tab.",
  held: "Reload this page to use your wallet again.",
};

async function copyPageUrl(url: string, host: HTMLElement | null): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return true;
    }
  } catch { /* fall through to selection copy */ }
  try {
    const area = document.createElement("textarea");
    area.value = url;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    (host ?? document.body).append(area);
    area.select();
    area.setSelectionRange(0, url.length);
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export interface SignInSheetProps {
  /** Null while the sheet is closed. */
  readonly state: SignInSheetState | null;
  /** Keep focus on Try again while a dismissible session read is pending. */
  readonly rechecking?: boolean;
  readonly forceMobile?: boolean;
  /** The remembered account, for "account". */
  readonly account?: string;
  /** Address copied by the browser-advice button; defaults to the current page. */
  readonly pageUrl?: string;
  /** True to sign in with that account, false to use another. */
  readonly onAccount?: (known: boolean) => void;
  readonly onRetry?: () => void;
  readonly onClose?: () => void;
  /** Defaults to reloading the page. */
  readonly onReload?: () => void;
  /** Element to restore focus to when closed after a lazy mount. */
  readonly returnFocus?: () => HTMLElement | undefined;
}

/**
 * Paper Flows/Auth/SignIn (node 115-0): a bottom sheet on a phone, a 440px
 * dialog on a computer, 220px high for compact states and taller when browser
 * advice adds a line and two buttons. Escape and the scrim close an error or a
 * cancellable wait, never a sign-in that is completing.
 */
export function SignInSheet(props: SignInSheetProps) {
  // The last state stays drawn while the sheet moves out of view.
  const state = createMemo<SignInSheetState>((last) => props.state ?? last ?? "working");
  const [copyState, setCopyState] = createSignal<"ready" | "copied" | "select">("ready");
  let actionsHost: HTMLDivElement | undefined;
  createEffect(() => props.state, () => { setCopyState("ready"); });
  const locked = () => state() === "working";
  const working = () => locked() || props.rechecking;
  const opening = () => state() === "opening" || state() === "opening-slow";
  const browserAdvice = () => state() === "opening-slow" || state() === "open-failed";
  const locale = () => liveStatusLocale();
  const words = () => choice[locale()];
  const openWords = () => openingWords[locale()];
  const heading = () => {
    const now = state();
    if (now === "account") return words().title;
    if (now === "waiting") return chainWaitWords(locale()).title;
    if (now === "opening" || now === "opening-slow") return openWords().title;
    if (now === "failed" || now === "open-failed") return failedWords[locale()].title;
    return headings[now];
  };
  /** It goes on by itself, and can be left. */
  const waiting = () => state() === "waiting";
  const localized = () => waiting() || state() === "failed" || opening() || state() === "open-failed";
  const reason = () => {
    const now = state();
    if (now === "waiting") return chainWaitWords(locale()).signIn;
    if (now === "opening-slow") return openWords().slow;
    if (now === "open-failed") return openWords().openFailed;
    return reasons[now];
  };
  const retries = () => state() === "failed" || state() === "busy" || state() === "open-failed";
  const pageHref = () => props.pageUrl ?? (typeof location === "undefined" ? "" : location.href);
  const copyLink = async (host: HTMLElement | null) => {
    const copied = await copyPageUrl(pageHref(), host);
    setCopyState(copied ? "copied" : "select");
  };

  return (
    <Modal
      open={props.state !== null}
      forceMobile={props.forceMobile}
      onOpenChange={(open) => {
        if (!open && !locked()) props.onClose?.();
      }}
    >
      <ModalContent
        class={`flex outline-none w-full max-w-[440px] flex-col items-center justify-center gap-0 px-5 max-md:max-w-none ${browserAdvice() ? "min-h-[220px] py-6" : "h-[220px] py-0"}`}
        hideCloseButton={locked()}
        hideCloseButtonOnMobile
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus?.();
          if (!target) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
      >
        <div
          class="flex flex-col items-center"
          role={state() === "account" ? undefined : working() || waiting() || opening() ? "status" : "alert"}
          aria-busy={working() || opening() ? "true" : undefined}
          data-sign-in-state={working() ? "working" : state()}
          {...(localized() ? liveStatusLocaleAttrs(locale()) : {})}
        >
          <Show when={state() !== "account"}>
            <StatusGlyph
              kind={working() || waiting() || opening() ? "waiting" : "failed"}
              class={working() || waiting() || opening() ? "text-primary" : undefined}
            />
          </Show>
          <ModalTitle
            class={`text-center text-xl font-semibold leading-7 ${state() === "account" ? "" : "mt-4"}`}
            {...(state() === "account" || localized() ? liveStatusLocaleAttrs(locale()) : {})}
          >
            {heading()}
          </ModalTitle>
          <Show when={state() === "account"}>
            <ModalDescription class="text-center">
              <span dir="ltr">{`${props.account?.slice(0, 6)}…${props.account?.slice(-4)}`}</span>
            </ModalDescription>
          </Show>
          <Show when={reason()}>
            {(line) => <ModalDescription class="text-center">{line()}</ModalDescription>}
          </Show>
        </div>
        <Show when={state() === "account"}>
          <div class="mt-6 flex w-full shrink-0 flex-col gap-2" {...liveStatusLocaleAttrs(locale())}>
            <Button size="lg" onClick={() => props.onAccount?.(true)}>{words().keep}</Button>
            <Button size="lg" variant="outline" onClick={() => props.onAccount?.(false)}>{words().another}</Button>
          </div>
        </Show>
        <Show when={state() === "opening"}>
          <Button
            class="mt-6 w-full shrink-0"
            size="lg"
            variant="outline"
            {...liveStatusLocaleAttrs(locale())}
            onClick={() => props.onClose?.()}
          >
            {openWords().cancel}
          </Button>
        </Show>
        <Show when={browserAdvice()}>
          <div ref={actionsHost} class="mt-6 flex w-full shrink-0 flex-col gap-2" {...liveStatusLocaleAttrs(locale())}>
            <Show
              when={copyState() !== "select"}
              fallback={
                <Input
                  aria-label={openWords().linkLabel}
                  class="w-full"
                  dir="ltr"
                  readonly
                  value={pageHref()}
                  onFocus={(event) => event.currentTarget.select()}
                />
              }
            >
              <Button
                size="lg"
                onClick={() => void copyLink(actionsHost ?? null)}
              >
                {copyState() === "copied" ? openWords().copied : openWords().copyLink}
              </Button>
            </Show>
            <Button
              size="lg"
              variant="outline"
              onClick={() => {
                if (state() === "open-failed") props.onRetry?.();
                else props.onClose?.();
              }}
            >
              {state() === "open-failed" ? failedWords[locale()].retry : openWords().cancel}
            </Button>
          </div>
        </Show>
        <Show when={!locked() && !waiting() && !opening() && !browserAdvice() && state() !== "account"}>
          <Button
            class="mt-6 w-full shrink-0"
            size="lg"
            {...(state() === "failed" ? liveStatusLocaleAttrs(locale()) : {})}
            aria-disabled={props.rechecking ? "true" : undefined}
            onClick={() => {
              if (props.rechecking) return;
              if (retries()) props.onRetry?.();
              else if (props.onReload) props.onReload();
              else location.reload();
            }}
          >
            {state() === "failed" ? failedWords[locale()].retry : retries() ? "Try again" : "Reload"}
          </Button>
        </Show>
      </ModalContent>
    </Modal>
  );
}
