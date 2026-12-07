import { Match, Show, Switch } from "solid-js";
import {
  Button,
  Modal,
  ModalContent,
  ModalDescription,
  ModalTitle,
  Spinner,
  Type,
  createMediaQuery,
} from "../design-system.ts";

export type SignInSheetState =
  | "choose"
  | "waiting"
  | "working"
  | "failed"
  | "unavailable";

export interface SignInSheetProps {
  readonly open: boolean;
  readonly state: SignInSheetState;
  readonly errorMessage?: string | null;
  readonly forceMobile?: boolean;
  readonly onContinue?: () => void;
  readonly onCancel?: () => void;
  readonly onOpenChange?: (open: boolean) => void;
}

/**
 * Responsive sign-in sheet/dialog matching Paper Flows/Auth/SignIn (node 115-0):
 * bottom sheet on phone, 440px centered dialog on desktop. Keeps the underlying
 * page dimmed in place with zero layout shift and blocks dismissal while
 * signing in completes.
 */
export function SignInSheet(props: SignInSheetProps) {
  const desktop = createMediaQuery("(min-width: 768px)");
  const isMobile = () => props.forceMobile ?? !desktop();
  const working = () => props.state === "working";
  const failedMessage = () =>
    props.errorMessage?.trim() || "Couldn’t sign in. Try again.";

  const handleOpenChange = (next: boolean) => {
    if (!next && working()) return;
    if (!next && props.state === "waiting") {
      props.onCancel?.();
    }
    props.onOpenChange?.(next);
  };

  return (
    <Modal
      open={props.open}
      modal={props.state !== "waiting"}
      forceMobile={props.forceMobile}
      onOpenChange={handleOpenChange}
    >
      <ModalContent
        aria-label="Sign in"
        class="w-full max-w-[440px] gap-0 px-5 pb-5 pt-4 max-md:max-w-none max-md:rounded-t-2xl"
        closeButtonDisabled={working()}
        hideCloseButton={working()}
        hideCloseButtonOnMobile
      >
        <Switch>
          <Match when={props.state === "working"}>
            <div
              class="flex items-center gap-3 py-4"
              role="status"
              aria-live="polite"
              aria-busy="true"
              data-sign-in-state="working"
            >
              <Spinner class="size-5 shrink-0 text-primary" decorative size="sm" />
              <ModalTitle class="sr-only">Sign in</ModalTitle>
              <ModalDescription class="sr-only">Signing in</ModalDescription>
              <Type as="p" variant="body" class="text-foreground">
                Signing in…
              </Type>
            </div>
          </Match>
          <Match when={props.state === "waiting"}>
            <div
              class="flex flex-col gap-5 py-2"
              data-sign-in-state="waiting"
              role="status"
              aria-live="polite"
            >
              <div class="flex flex-col items-center gap-1 text-center">
                <ModalTitle variant="h2" class="text-center">
                  Sign in
                </ModalTitle>
                <ModalDescription class="text-center text-sm">
                  Finish in the new window, then come back here.
                </ModalDescription>
              </div>
              <Show when={isMobile() && props.onCancel}>
                <Button
                  class="h-12 w-full"
                  variant="outline"
                  onClick={() => props.onCancel?.()}
                >
                  Cancel
                </Button>
              </Show>
            </div>
          </Match>
          <Match when={true}>
            <div
              class="flex flex-col gap-4 py-1"
              data-sign-in-state={props.state}
            >
              <div class="flex flex-col items-center gap-1 text-center">
                <ModalTitle variant="h2" class="text-center">
                  Sign in
                </ModalTitle>
                <ModalDescription class="text-center text-sm">
                  Share music. Find your people.
                </ModalDescription>
              </div>
              <Button
                class="h-12 w-full"
                disabled={props.state === "unavailable"}
                onClick={() => props.onContinue?.()}
              >
                Continue
              </Button>
              <Type
                as="p"
                variant="caption"
                class="text-center text-xs text-muted-foreground"
              >
                By continuing, you agree to the{" "}
                <a
                  class="underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href="/terms"
                  target="_blank"
                  rel="noopener"
                >
                  Terms
                </a>{" "}
                and{" "}
                <a
                  class="underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href="/privacy"
                  target="_blank"
                  rel="noopener"
                >
                  Privacy Policy
                </a>
                .
              </Type>
              <Show when={props.state === "failed"}>
                <Type
                  as="p"
                  role="alert"
                  variant="body"
                  class="text-center text-sm text-destructive-text"
                >
                  {failedMessage()}
                </Type>
              </Show>
              <Show when={props.state === "unavailable"}>
                <Type
                  as="p"
                  role="alert"
                  variant="body"
                  class="text-center text-sm text-destructive-text"
                >
                  Sign-in can’t start right now. Reload the page to try again.
                </Type>
              </Show>
            </div>
          </Match>
        </Switch>
      </ModalContent>
    </Modal>
  );
}
