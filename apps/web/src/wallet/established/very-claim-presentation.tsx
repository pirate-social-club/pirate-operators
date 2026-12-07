// Palm-scan claim sheet matching Paper Flows/Wallet/Claim (2QA-0, 2RP-0, 2WW-0).
// Preserves real testnet Very verification intents, QR code, launch URL, and cancel/check flow.
import { Show } from "solid-js";
import type { VerificationIntent } from "../../../../../packages/rewards/contracts.ts";
import {
  Button,
  buttonVariants,
  cn,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  Type,
} from "../../design-system.ts";

export function VeryClaimPresentation(props: {
  intent: VerificationIntent;
  amountLabel?: string;
  qr: string;
  notice: string;
  busy: boolean;
  retrying: boolean;
  onCheck: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onCancel();
      }}
    >
      <ModalContent
        mobileSide="bottom"
        closeButtonDisabled={props.busy}
        class="flex max-h-[90dvh] w-full flex-col overflow-y-auto px-5 pb-6 pt-4 md:max-w-[480px] md:p-6"
      >
        <section
          data-route-path="/verify/very"
          class="flex w-full flex-col gap-4 md:gap-5"
        >
          <div
            aria-hidden="true"
            class="mx-auto h-1 w-12 shrink-0 rounded-full bg-muted md:hidden"
          />
          <ModalHeader class="gap-1.5 text-start">
            <ModalTitle>
              {props.amountLabel
                ? `Claim ${props.amountLabel}`
                : "Claim your winnings"}
            </ModalTitle>
            <ModalDescription>
              You need a palm scan before you can claim. It takes about a minute.
            </ModalDescription>
          </ModalHeader>
          <Show when={props.qr}>
            <div class="self-center rounded-lg bg-white p-2">
              <img
                src={props.qr}
                width="240"
                height="240"
                alt="Scan with Very to verify this claim"
                class="block size-60"
              />
            </div>
          </Show>
          <Type
            as="p"
            role="status"
            variant="caption"
            class="text-center text-muted-foreground"
          >
            Waiting for Very. Come back here when you're done.
          </Type>
          <Show when={props.notice}>
            <Type as="p" role="alert" variant="body" class="text-destructive-text">
              {props.notice}
            </Type>
          </Show>
          <div class="flex w-full flex-col gap-2">
            <Show when={props.intent.launch_url}>
              <a
                href={props.intent.launch_url!}
                rel="noreferrer"
                class={cn(
                  buttonVariants(),
                  "inline-flex h-12 w-full items-center justify-center",
                )}
              >
                Scan palm
              </a>
            </Show>
            <Show when={props.retrying}>
              <Button
                type="button"
                class="h-12 w-full"
                disabled={props.busy}
                onClick={props.onCheck}
              >
                Check palm scan
              </Button>
            </Show>
            <Button
              type="button"
              variant="secondary"
              class="h-12 w-full"
              disabled={props.busy}
              onClick={props.onCancel}
            >
              Cancel
            </Button>
          </div>
        </section>
      </ModalContent>
    </Modal>
  );
}
