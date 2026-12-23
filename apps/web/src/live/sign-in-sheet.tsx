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
import { CommunityDocuments } from "../ui/community-documents.tsx";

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
  /** Defaults to reloading the page. */
  readonly onReload?: () => void;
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
            {/* The same room above the row and down to the links: the window's
                pt-4 and this pt-4 above, this pb-5 and the links' pt-3 below. */}
            <div
              class="flex items-center justify-center gap-3 pb-5 pt-4"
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
                onClick={() => {
                  if (props.state !== "unavailable") props.onContinue?.();
                  else if (props.onReload) props.onReload();
                  else location.reload();
                }}
              >
                {props.state === "unavailable" ? "Reload" : "Continue"}
              </Button>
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
                  Sign-in can’t start right now.
                </Type>
              </Show>
            </div>
          </Match>
        </Switch>
        {/* In every state: the wallet window opens at once, so most people see
            only "Signing in…". Plain links; the signed message is unchanged. */}
        <CommunityDocuments class="pt-3" />
      </ModalContent>
    </Modal>
  );
}
