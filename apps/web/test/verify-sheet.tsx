// Offline preview of Parts/Verification/VerifySheet. The code contains plain text.
import { createSignal, onCleanup, Show } from "solid-js";
import { Button, Modal, ModalContent, ModalDescription, ModalHeader, ModalTitle, Spinner } from "../src/design-system.ts";

export function VerifySheet(props: { community: string; onCancel: () => void; onVerified: () => void }) {
  const [waiting, setWaiting] = createSignal(false);
  let footer: HTMLDivElement | undefined;
  let timer: number | undefined;
  const clear = () => window.clearTimeout(timer);
  onCleanup(clear);
  const cancel = () => {
    clear();
    props.onCancel();
  };
  const scan = () => {
    if (waiting()) return;
    setWaiting(true);
    footer?.querySelector<HTMLButtonElement>("button:last-child")?.focus();
    timer = window.setTimeout(props.onVerified, 1600);
  };
  return (
    <Modal open onOpenChange={open => { if (!open) cancel(); }}>
      <ModalContent mobileSide="bottom" hideCloseButtonOnMobile
        onCloseAutoFocus={event => event.preventDefault()}
        class="gap-0 bg-background px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))] md:w-[min(100%-2rem,544px)] md:max-w-[544px] md:p-6">
        <div aria-hidden="true" class="mx-auto mb-3 h-1.5 w-12 rounded-full bg-border md:hidden" />
        <ModalHeader class="gap-2 space-y-0 pe-0 text-start md:pe-10">
          <ModalTitle variant="h2">Join {props.community}</ModalTitle>
          <ModalDescription class="text-base text-muted-foreground" aria-live="polite">
            <Show when={!waiting()} fallback="Waiting for Very. Come back here when you’re done.">
              <span class="md:hidden">Palm scan with the Very app.</span>
              <span class="hidden md:inline">Scan with the Very app.</span>
            </Show>
          </ModalDescription>
        </ModalHeader>
        <Show when={!waiting()} fallback={<div class="flex justify-center py-6"><Spinner decorative /></div>}>
          <img src="/storybook/sample-scan.svg" width="184" height="184" class="mx-auto mt-5 hidden rounded-lg md:block"
            alt="Sample code for this preview" />
        </Show>
        <p class="py-4 text-sm text-muted-foreground md:text-center">Preview only. No scan or app required.</p>
        <div ref={el => { footer = el; }} class="flex flex-col gap-3 border-t border-border-soft pt-5 md:flex-row-reverse">
          <Show when={!waiting()}>
            <Button class="md:flex-1" onClick={scan}>
              <span class="md:hidden">Open Very</span><span class="hidden md:inline">Simulate scan</span>
            </Button>
          </Show>
          <Button class="md:flex-1" variant="outline" onClick={cancel}>Cancel</Button>
        </div>
      </ModalContent>
    </Modal>
  );
}
