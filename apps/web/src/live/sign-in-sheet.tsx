import { createMemo, Show } from "solid-js";
import { Button, Modal, ModalContent, ModalDescription, ModalTitle } from "../design-system.ts";
import { StatusGlyph } from "../ui/error-state.tsx";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../live-status-locale.ts";
import { chainWaitWords } from "./chain-wait.ts";

export type SignInSheetState = "account" | "working" | "failed" | "unavailable" | "busy" | "held" | "waiting";

const headings: Record<Exclude<SignInSheetState, "account" | "waiting">, string> = {
  working: "Signing in…",
  failed: "Couldn’t sign in",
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
/** Another use of the wallet has not ended, in another tab or in this one. */
const reasons: Partial<Record<SignInSheetState, string>> = {
  busy: "Your wallet is busy in another tab.",
  held: "Reload this page to use your wallet again.",
};

export interface SignInSheetProps {
  /** Null while the sheet is closed. */
  readonly state: SignInSheetState | null;
  readonly forceMobile?: boolean;
  /** The remembered account, for "account". */
  readonly account?: string;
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
 * dialog on a computer, always 220px high so it never jumps. Escape and the
 * scrim close an error, never a sign-in that is completing.
 */
export function SignInSheet(props: SignInSheetProps) {
  // The last state stays drawn while the sheet moves out of view.
  const state = createMemo<SignInSheetState>((last) => props.state ?? last ?? "working");
  const working = () => state() === "working";
  const locale = () => liveStatusLocale();
  const words = () => choice[locale()];
  const heading = () => {
    const now = state();
    if (now === "account") return words().title;
    if (now === "waiting") return chainWaitWords(locale()).title;
    if (now === "failed") return failedWords[locale()].title;
    return headings[now];
  };
  /** It goes on by itself, and can be left. */
  const waiting = () => state() === "waiting";
  const reason = () => (waiting() ? chainWaitWords(locale()).signIn : reasons[state()]);
  const retries = () => state() === "failed" || state() === "busy";

  return (
    <Modal
      open={props.state !== null}
      forceMobile={props.forceMobile}
      onOpenChange={(open) => {
        if (!open && !working()) props.onClose?.();
      }}
    >
      <ModalContent
        class="flex h-[220px] outline-none w-full max-w-[440px] flex-col items-center justify-center gap-0 px-5 py-0 max-md:max-w-none"
        hideCloseButton={working()}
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
          role={state() === "account" ? undefined : working() || waiting() ? "status" : "alert"}
          aria-busy={working() ? "true" : undefined}
          data-sign-in-state={state()}
          {...(waiting() || state() === "failed" ? liveStatusLocaleAttrs(locale()) : {})}
        >
          <Show when={state() !== "account"}>
            <StatusGlyph
              kind={working() || waiting() ? "waiting" : "failed"}
              class={working() || waiting() ? "text-primary" : undefined}
            />
          </Show>
          <ModalTitle
            class={`text-center text-xl font-semibold leading-7 ${state() === "account" ? "" : "mt-4"}`}
            {...(state() === "account" || state() === "failed" ? liveStatusLocaleAttrs(locale()) : {})}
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
        <Show when={!working() && !waiting() && state() !== "account"}>
          <Button
            class="mt-6 w-full shrink-0"
            size="lg"
            {...(state() === "failed" ? liveStatusLocaleAttrs(locale()) : {})}
            onClick={() => {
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
