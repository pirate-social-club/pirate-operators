import { Show, createUniqueId } from "solid-js";
import {
  Modal,
  ModalContent,
  ModalTitle,
  Button,
  Input,
} from "../design-system.ts";
import { StatusGlyph } from "../ui/error-state.tsx";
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

/** Paper Flows/Auth/ChooseHandle (node a1679), on the sign-in surface and one
 * height. Choosing shows a field, with everything at its left edge. From the
 * claim on it is one centred message. Phone: a bottom sheet closed by tapping
 * outside. Desktop: a 440px dialog with a close mark. The required sheet has no
 * way to close until it fails. When the chain is slow to confirm, both say so,
 * and a sheet that can be closed offers to. */
export function ChooseHandle(props: ChooseHandleProps) {
  const id = createUniqueId();
  let field: HTMLInputElement | undefined;
  const phase = () => props.state.phase;
  const closable = () => canCloseHandle(props.state);
  const choosing = () => !["getting", "done", "failed"].includes(phase());
  const slow = () => phase() === "getting" && props.state.confirming;
  const hint = () => {
    switch (phase()) {
      case "quote-retry": return "Couldn’t check that handle.";
      case "checking": return "Checking…";
      case "available": return "Available.";
      case "taken": return "That handle is taken. Try another.";
      case "invalid": return props.state.invalid === "hyphens"
        ? "No hyphen first, last, or third and fourth."
        : "Use lowercase letters, numbers and hyphens.";
      default: return "8–63 characters.";
    }
  };
  const wrong = () => phase() === "taken" || phase() === "invalid";
  const message = () => {
    // The last claim may be an expired one for another handle.
    const wanted = props.state.label + "." + props.state.tld;
    const name = phase() === "getting" ? wanted : props.state.claim?.name ?? wanted;
    switch (phase()) {
      case "done": return { kind: "done", title: name, line: "Your handle is ready.", button: "Done" } as const;
      case "failed": return { kind: "failed", title: "Couldn’t claim handle",
        line: "Try later from your profile.", button: "Close" } as const;
      default: return { kind: "waiting", title: slow() ? "Still claiming handle…" : "Claiming handle…",
        line: name, button: slow() && closable() ? "Continue" : undefined } as const;
    }
  };
  return (
    <Modal open={props.state.mode !== null} forceMobile={props.forceMobile}
      onOpenChange={(open) => { if (!open && closable()) props.onClose(); }}>
      <ModalContent
        mobileSide="bottom"
        hideCloseButton={!closable()}
        hideCloseButtonOnMobile
        onOpenAutoFocus={(event) => {
          if (field && choosing()) { event.preventDefault(); field.focus(); }
        }}
        onCloseAutoFocus={(event) => {
          const target = props.returnFocus();
          if (target?.isConnected && target.getClientRects().length > 0) {
            event.preventDefault(); target.focus({ preventScroll: true });
          }
        }}
        class="flex max-h-[90dvh] min-h-[252px] w-full max-w-[440px] flex-col justify-center gap-0 overflow-y-auto outline-none px-5 py-[31px] max-md:max-w-none"
      >
        <div data-handle-phase={phase()} data-handle-mode={props.state.mode ?? "closed"}>
          <Show when={choosing()} fallback={
            <div class="flex flex-col items-center text-center">
              <div class="flex max-w-full flex-col items-center" role={phase() === "failed" ? "alert" : "status"}
                aria-busy={phase() === "getting" ? "true" : undefined}>
                <StatusGlyph kind={message().kind}
                  class={message().kind === "waiting" ? "text-primary" : undefined} />
                <ModalTitle class="mt-4 max-w-full break-all text-center text-xl font-semibold leading-7">
                  <bdi>{message().title}</bdi>
                </ModalTitle>
                <p class="mt-2 max-w-full break-all text-base leading-6 text-muted-foreground">
                  <bdi>{message().line}</bdi>
                </p>
              </div>
              <Show when={message().button}>
                <Button class="mt-6 w-full" size="lg" onClick={() => props.onClose()}>{message().button}</Button>
              </Show>
            </div>
          }>
            <form class="flex flex-col" onSubmit={(event) => { event.preventDefault(); props.onSubmit(); }}>
              <ModalTitle class="text-start text-xl font-semibold leading-7">Choose your handle</ModalTitle>
              <label class="sr-only" for={id + "-handle"}>Handle</label>
              <div dir="ltr" class={"mt-5 flex h-11 items-center rounded-[var(--radius-lg)] border bg-background px-4 focus-within:ring-2 "
                + (wrong() ? "border-destructive focus-within:ring-destructive" : "border-input focus-within:ring-ring")}>
                <Input ref={(element: HTMLInputElement) => { field = element; }}
                  id={id + "-handle"}
                  class="h-full min-w-0 border-0 px-0 shadow-none focus-visible:ring-0"
                  value={props.state.label} autocomplete="off" autocapitalize="none"
                  inputmode="text" enterkeyhint="go" spellcheck={false} maxlength={63}
                  aria-describedby={id + "-hint"}
                  aria-invalid={wrong() ? "true" : undefined}
                  onInput={(event) => props.onInput(event.currentTarget.value)}
                />
                <span class="shrink-0 text-muted-foreground">.{props.state.tld}</span>
              </div>
              <p id={id + "-hint"} role="status" aria-live="polite"
                class={"mt-2 text-start text-base leading-6 "
                  + (wrong() || phase() === "quote-retry" ? "text-destructive-text" : "text-muted-foreground")}>
                {hint()}
              </p>
              <Button class="mt-4 w-full" size="lg" type="submit"
                disabled={phase() !== "available" && phase() !== "quote-retry"}>
                {phase() === "quote-retry" ? "Try again" : "Claim handle"}
              </Button>
              <Show when={phase() === "quote-retry" && props.state.mode === "required"}>
                <Button class="mt-3 w-full" size="lg" type="button" variant="outline" onClick={() => props.onClose()}>
                  Continue without a handle
                </Button>
              </Show>
            </form>
          </Show>
        </div>
      </ModalContent>
    </Modal>
  );
}
