import { Show, createUniqueId } from "solid-js";
import {
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  Button,
  Input,
} from "../design-system.ts";
import { canCloseHandle, type HandleStepState } from "./handle-step.ts";

export interface ChooseHandleProps {
  readonly state: HandleStepState;
  /** Stories only: force the phone sheet or the desktop dialog. */
  readonly forceMobile?: boolean;
  readonly returnFocus: () => HTMLElement | undefined;
  readonly onInput: (label: string) => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
}

/** Paper Flows/Auth/ChooseHandle: one field with a fixed suffix and one button.
 * Phone: a bottom sheet closed by tapping outside. Desktop: a 440px dialog
 * with a close mark. The required sheet has no way to close until it fails.
 * When the chain is slow to confirm, both say so, and a sheet that can be
 * closed offers to. */
export function ChooseHandle(props: ChooseHandleProps) {
  const id = createUniqueId();
  let field: HTMLInputElement | undefined;
  const phase = () => props.state.phase;
  const closable = () => canCloseHandle(props.state);
  const confirming = () => phase() === "getting" && props.state.confirming;
  const hint = () => {
    switch (phase()) {
      case "quote-retry": return "Couldn't check availability. Try again or edit the handle.";
      case "checking": return "Checking…";
      case "getting": return confirming()
        ? "Still confirming your handle on testnet…" : "Available.";
      case "available": return "Available.";
      case "taken": return "That handle is taken. Try another.";
      case "invalid": return props.state.invalid === "hyphens"
        ? "No hyphen first, last, or third and fourth."
        : "Use lowercase letters, numbers and hyphens.";
      case "failed": return "Couldn't get it right now. Try later from your profile.";
      default: return "8–63 characters.";
    }
  };
  const error = () => ["taken", "invalid", "failed"].includes(phase());
  return (
    <Modal open={props.state.mode !== null} forceMobile={props.forceMobile}
      onOpenChange={(open) => { if (!open && closable()) props.onClose(); }}>
      <ModalContent
        aria-label={phase() === "done" ? "Your handle is ready" : "Choose your handle"}
        mobileSide="bottom"
        hideCloseButton={!closable()}
        hideCloseButtonOnMobile
        onOpenAutoFocus={(event) => {
          if (field && phase() !== "done") { event.preventDefault(); field.focus(); }
        }}
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus();
          if (target?.isConnected && target.getClientRects().length > 0) {
            event.preventDefault(); target.focus({ preventScroll: true });
          }
        }}
        class="max-h-[90dvh] overflow-y-auto rounded-t-[var(--radius-sheet)] bg-background px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] pt-6 sm:max-w-[440px] sm:rounded-[var(--radius-xl)] sm:p-8"
      >
        <div class="flex flex-col gap-6" data-handle-phase={phase()} data-handle-mode={props.state.mode ?? "closed"}>
          <Show when={phase() === "done"} fallback={
            <>
              <ModalHeader class="text-start">
                <ModalTitle>Choose your handle</ModalTitle>
              </ModalHeader>
              <form class="flex flex-col gap-5" onSubmit={(event) => {
                event.preventDefault();
                if (phase() === "failed") props.onClose();
                else props.onSubmit();
              }}>
                <div class="flex flex-col gap-2">
                  <label class="text-sm font-semibold" for={id + "-handle"}>Handle</label>
                  <div class="flex items-center rounded-[var(--radius-lg)] border border-input bg-background px-4 focus-within:ring-2 focus-within:ring-ring" dir="ltr">
                    <Input ref={(element: HTMLInputElement) => { field = element; }}
                      id={id + "-handle"}
                      class="min-w-0 border-0 px-0 shadow-none focus-visible:ring-0"
                      value={props.state.label} autocomplete="off" autocapitalize="none"
                      inputmode="text" enterkeyhint="go" spellcheck={false} maxlength={63}
                      disabled={phase() === "getting" || phase() === "failed"}
                      aria-describedby={id + "-hint"}
                      aria-invalid={error() && phase() !== "failed" ? "true" : undefined}
                      onInput={(event) => props.onInput(event.currentTarget.value)}
                    />
                    <span class="shrink-0 text-muted-foreground">.{props.state.tld}</span>
                  </div>
                  <p id={id + "-hint"} role="status" aria-live="polite"
                    class={"text-sm " + (error() ? "text-destructive-text" : "text-muted-foreground")}>
                    {hint()}
                  </p>
                </div>
                <Show when={phase() === "failed"} fallback={
                  <div class="flex flex-col gap-3">
                    <Button class="w-full" type="submit" loading={phase() === "getting"}
                      disabled={phase() !== "available" && phase() !== "quote-retry"}>
                      {phase() === "quote-retry" ? "Try again"
                        : phase() === "getting" ? "Getting your handle…" : "Get handle"}
                    </Button>
                    <Show when={phase() === "quote-retry" && props.state.mode === "required"}>
                      <Button class="w-full" type="button" variant="outline" onClick={() => props.onClose()}>
                        Continue without a handle
                      </Button>
                    </Show>
                    <Show when={confirming() && closable()}>
                      <Button class="w-full" type="button" variant="outline" onClick={() => props.onClose()}>
                        Continue without waiting
                      </Button>
                    </Show>
                  </div>
                }>
                  <Button class="w-full" type="submit">Close</Button>
                </Show>
              </form>
            </>
          }>
            <ModalHeader class="text-start">
              <ModalTitle>Your handle is ready</ModalTitle>
            </ModalHeader>
            <p class="break-all text-center text-xl font-semibold" dir="ltr" role="status">
              {props.state.claim?.name}
            </p>
            <Button class="w-full" onClick={() => props.onClose()}>Done</Button>
          </Show>
        </div>
      </ModalContent>
    </Modal>
  );
}
