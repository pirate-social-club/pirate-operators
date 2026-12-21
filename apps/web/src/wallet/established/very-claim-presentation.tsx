// Palm-scan claim sheets matching Paper Flows/Wallet/Claim:
// - VeryClaimPrompt (2QA-0 phone / 2WW-0 desktop): compact pre-launch prompt before opening Very.
// - VeryClaimPresentation (2RP-0 waiting + 2XE-0 verifier panel): active waiting state with QR fallback and direct Very link.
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

export function isNativeVerifierScheme(url: string): boolean {
  return url.startsWith("veros:");
}

export function safeVerifierLaunchUrl(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol === "veros:" && url.hostname === "verify") {
      return url.toString();
    }
    if (url.protocol === "https:") return url.toString();
    if (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    ) {
      return url.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function VeryClaimPrompt(props: {
  amountLabel?: string;
  notice?: string;
  noticeLang?: string;
  noticeDir?: "ltr" | "rtl";
  busy: boolean;
  onScanPalm: () => void;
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
          data-claim-sheet-state="prompt"
          class="flex w-full flex-col gap-4 md:gap-6"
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
          <Show when={props.notice}>
            <Type
              as="p"
              role="alert"
              variant="body"
              class="text-destructive-text"
              lang={props.noticeLang}
              dir={props.noticeDir}
            >
              {props.notice}
            </Type>
          </Show>
          <div class="flex w-full flex-col gap-2">
            <Button
              type="button"
              class="h-12 w-full"
              disabled={props.busy}
              onClick={props.onScanPalm}
            >
              {props.busy ? "Opening Very…" : "Scan palm"}
            </Button>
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

export function VeryClaimPresentation(props: {
  intent: VerificationIntent;
  amountLabel?: string;
  accountLabel?: string;
  qr: string;
  notice: string;
  noticeLang?: string;
  noticeDir?: "ltr" | "rtl";
  busy: boolean;
  retrying: boolean;
  verifierOpened?: boolean;
  onOpenVerifier?: () => void;
  onCheck: () => void;
  onCancel: () => void;
}) {
  const isOpening = () => props.intent.state === "opening";
  const safeLaunchUrl = () =>
    isOpening() ? null : safeVerifierLaunchUrl(props.intent.launch_url);
  const waiting = () =>
    !isOpening() && (props.verifierOpened !== false || !safeLaunchUrl());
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
          data-claim-sheet-state={
            isOpening() ? "opening" : waiting() ? "waiting" : "ready"
          }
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
              <span role="status">
                {isOpening()
                  ? "That did not open. Press Claim again in a moment."
                  : waiting()
                    ? props.accountLabel
                      ? `Waiting for Very. Come back here when you're done. You'll return to ${props.accountLabel} and this win.`
                      : "Waiting for Very. Come back here when you're done."
                    : props.accountLabel
                      ? `Open Very to scan your palm, or scan the QR code below. You'll return to ${props.accountLabel} and this win.`
                      : "Open Very to scan your palm, or scan the QR code below."}
              </span>
            </ModalDescription>
          </ModalHeader>
          <Show when={!isOpening() && (props.qr || safeLaunchUrl())}>
            <div
              data-very-verifier-panel
              class="flex w-full flex-col items-center gap-3 rounded-xl border border-border-soft bg-card p-4"
            >
              <Type
                as="p"
                variant="label"
                class="self-start text-foreground"
              >
                Scan with the Very app
              </Type>
              <Show when={props.qr}>
                <div class="rounded-lg bg-white p-2">
                  <img
                    src={props.qr}
                    width="240"
                    height="240"
                    alt="Scan with Very to verify this claim"
                    class="block size-60"
                  />
                </div>
              </Show>
              <Show when={safeLaunchUrl()}>
                {(href) => {
                  const native = () => isNativeVerifierScheme(href());
                  return (
                    <a
                      href={href()}
                      target={native() ? undefined : "_blank"}
                      rel={native() ? undefined : "noopener noreferrer"}
                      onClick={() => {
                        if (!native()) props.onOpenVerifier?.();
                      }}
                      class={cn(
                        buttonVariants(),
                        "inline-flex h-11 w-full items-center justify-center",
                      )}
                    >
                      Open Very
                    </a>
                  );
                }}
              </Show>
            </div>
          </Show>
          <Show when={props.notice}>
            <Type
              as="p"
              role="alert"
              variant="body"
              class="text-destructive-text"
              lang={props.noticeLang}
              dir={props.noticeDir}
            >
              {props.notice}
            </Type>
          </Show>
          <div class="flex w-full flex-col gap-2">
            <Show when={!isOpening() && props.retrying}>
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
