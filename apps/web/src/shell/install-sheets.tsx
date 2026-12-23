// Paper Parts/Shell/AddToHomeScreen, display only. Opened from the device row in
// Notifications. Android and computers use the browser's own install prompt, so
// only iPhone has steps to show.
import type { ParentProps } from "solid-js";
import {
  Button,
  IconDotsThree,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  cn,
} from "../design-system.ts";

interface SheetProps {
  readonly onClose: () => void;
  readonly onCloseAutoFocus?: (event: Event) => void;
}

const phoneSheet =
  "block max-h-[90dvh] overflow-y-auto bg-card px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))]";

function Grabber() {
  return <div aria-hidden="true" class="mx-auto mb-3 h-1.5 w-12 rounded-full bg-border" />;
}

function CloseFooter(props: { onClose: () => void }) {
  return (
    <div class="mt-4 border-t border-border-soft pt-3">
      <Button class="w-full" size="lg" variant="outline" onClick={() => props.onClose()}>Close</Button>
    </div>
  );
}

/** iOS draws these two in its Share menu; the kit has neither. */
export function IconPlusSquare(props: { class?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
      stroke-linecap="round" class={props.class}>
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="M12 8v8M8 12h8" />
    </svg>
  );
}

function IconShareUp(props: { class?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
      stroke-linecap="round" stroke-linejoin="round" class={props.class}>
      <path d="M12 3v12M8 7l4-4 4 4" />
      <path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
    </svg>
  );
}

function IconCheckSquare(props: { class?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
      stroke-linecap="round" stroke-linejoin="round" class={props.class}>
      <rect x="4" y="4" width="16" height="16" rx="4" />
      <path d="M9 12l2 2 4-4" />
    </svg>
  );
}

function Step(props: ParentProps) {
  return (
    <li class="flex items-center gap-3 rounded-lg bg-background px-3 py-2.5 text-[15px] font-medium leading-5">
      {props.children}
    </li>
  );
}

export function AddToHomeScreenSheet(props: SheetProps) {
  return (
    <Modal open forceMobile onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButton onCloseAutoFocus={props.onCloseAutoFocus} class={phoneSheet}>
        <Grabber />
        <ModalHeader class="space-y-0 text-start">
          <ModalTitle variant="h2" class="text-[22px] leading-7">Add to home screen</ModalTitle>
        </ModalHeader>
        <ol class="mt-4 flex list-none flex-col gap-2 p-0">
          <Step>
            <span class="flex shrink-0 items-center gap-1.5">
              <IconShareUp class="size-[18px]" />
              <IconDotsThree class="size-[18px]" />
            </span>
            <span>1. Tap Share, or the three dots first</span>
          </Step>
          <Step>
            <IconPlusSquare class="size-[18px] shrink-0" />
            <span>2. Tap Add to Home Screen</span>
          </Step>
          <Step>
            <IconCheckSquare class="size-[18px] shrink-0" />
            <span>3. Open it from your home screen</span>
          </Step>
        </ol>
        <CloseFooter onClose={props.onClose} />
      </ModalContent>
    </Modal>
  );
}

export function NotificationsOffSheet(props: SheetProps & { readonly device: "phone" | "desktop" }) {
  const phone = () => props.device === "phone";
  return (
    <Modal open forceMobile={phone()} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent mobileSide="bottom" hideCloseButton={phone()} onCloseAutoFocus={props.onCloseAutoFocus}
        class={phone() ? phoneSheet : "block w-[min(100%-2rem,30rem)] max-w-[30rem] bg-card p-6"}>
        {phone() ? <Grabber /> : null}
        <ModalHeader class={cn("space-y-0 text-start", phone() ? "gap-2 pe-0" : "gap-1.5 pe-10")}>
          <ModalTitle variant="h2" class={phone() ? "text-[22px] leading-7" : "text-2xl leading-8"}>
            Notifications are off
          </ModalTitle>
          <ModalDescription class="text-[15px] leading-[22px]">
            Allow notifications in your settings.
          </ModalDescription>
        </ModalHeader>
        {phone() ? <CloseFooter onClose={props.onClose} /> : null}
      </ModalContent>
    </Modal>
  );
}
