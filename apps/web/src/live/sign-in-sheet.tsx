import { createMemo, Show } from "solid-js";
import { Button, Modal, ModalContent, ModalDescription, ModalTitle } from "../design-system.ts";
import { StatusGlyph } from "../ui/error-state.tsx";

export type SignInSheetState = "working" | "failed" | "unavailable" | "busy" | "held";

const headings: Record<SignInSheetState, string> = {
  working: "Signing in…",
  failed: "Couldn’t sign in",
  unavailable: "Can’t sign in right now",
  busy: "Couldn’t sign in",
  held: "Couldn’t sign in",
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
  readonly onRetry?: () => void;
  readonly onClose?: () => void;
  /** Defaults to reloading the page. */
  readonly onReload?: () => void;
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
        hideCloseButton
      >
        <div
          class="flex flex-col items-center"
          role={working() ? "status" : "alert"}
          aria-busy={working() ? "true" : undefined}
          data-sign-in-state={state()}
        >
          <StatusGlyph
            kind={working() ? "waiting" : "failed"}
            class={working() ? "text-primary" : undefined}
          />
          <ModalTitle class="mt-4 text-center text-xl font-semibold leading-7">
            {headings[state()]}
          </ModalTitle>
          <Show when={reasons[state()]}>
            {(reason) => <ModalDescription class="text-center">{reason()}</ModalDescription>}
          </Show>
        </div>
        <Show when={!working()}>
          <Button
            class="mt-6 w-full shrink-0"
            size="lg"
            onClick={() => {
              if (retries()) props.onRetry?.();
              else if (props.onReload) props.onReload();
              else location.reload();
            }}
          >
            {retries() ? "Try again" : "Reload"}
          </Button>
        </Show>
      </ModalContent>
    </Modal>
  );
}
