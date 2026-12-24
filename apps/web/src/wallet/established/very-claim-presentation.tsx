// Palm-scan claim sheets matching Paper Flows/Wallet/Claim:
// - VeryClaimPrompt: the human check before Very opens, in the words of Paper Parts/Verification/VerifySheet.
//   On a computer it only stands in while the QR code loads, and offers New code when there is none to show.
// - VeryClaimPresentation: a phone waits for Very, or offers to open it again when it did not open.
//   A computer shows the QR code to scan with a phone; app links stay on phones and tablets.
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
import { deviceRunsVerifierApp } from "../../lib/verifier-device.ts";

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

const TITLE = "Prove you’re human";
const USE_THE_APP = "Use the Very app.";

/** Takes the place of the line under the heading. */
function ClaimNotice(props: { notice?: string; noticeLang?: string; noticeDir?: "ltr" | "rtl" }) {
  return (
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
  );
}

export function VeryClaimPrompt(props: {
  notice?: string;
  noticeLang?: string;
  noticeDir?: "ltr" | "rtl";
  busy: boolean;
  /** The last code request ran out of time. */
  timedOut?: boolean;
  /** This palm belongs to another account, so no other code is offered. */
  linked?: boolean;
  onScanPalm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <ModalContent
        mobileSide="bottom"
        class="flex max-h-[90dvh] w-full flex-col overflow-y-auto px-5 pb-6 pt-4 md:max-w-[480px] md:p-6"
      >
        <section
          data-claim-sheet-state={props.linked ? "linked" : deviceRunsVerifierApp() ? "prompt" : "code"}
          class="flex w-full flex-col gap-4 md:gap-6"
        >
          <div
            aria-hidden="true"
            class="mx-auto h-1 w-12 shrink-0 rounded-full bg-muted md:hidden"
          />
          <ModalHeader class="gap-1.5 text-start">
            <ModalTitle>
              {TITLE}
            </ModalTitle>
            <Show when={props.notice} fallback={<ModalDescription>{USE_THE_APP}</ModalDescription>}>
              <ClaimNotice {...props} />
            </Show>
          </ModalHeader>
          <div class="flex w-full flex-col gap-2">
            <Show when={!props.linked}>
              <Button
                type="button"
                class="h-12 w-full"
                disabled={props.busy}
                onClick={props.onScanPalm}
              >
                {deviceRunsVerifierApp()
                  ? props.busy
                    ? "Opening Very…"
                    : props.timedOut
                      ? "New code"
                      : "Open Very"
                  : props.busy
                    ? "Loading QR code…"
                    : "New code"}
              </Button>
            </Show>
            <Button
              type="button"
              variant="outline"
              class="h-12 w-full"
              onClick={props.onCancel}
            >
              {props.linked ? "Close" : "Cancel"}
            </Button>
          </div>
        </section>
      </ModalContent>
    </Modal>
  );
}

export function VeryClaimPresentation(props: {
  intent: VerificationIntent;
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
  const scanWithPhone = () => !!safeLaunchUrl() && !deviceRunsVerifierApp();
  // A computer cannot see the scan begin, so it only shows the code.
  const waiting = () =>
    !isOpening() &&
    !scanWithPhone() &&
    (props.verifierOpened !== false || !safeLaunchUrl());
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <ModalContent
        mobileSide="bottom"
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
              {TITLE}
            </ModalTitle>
            <Show when={!props.notice} fallback={<ClaimNotice {...props} />}>
              <ModalDescription>
                <span role="status">
                  {isOpening()
                    ? "Didn’t open. Press Claim again."
                    : waiting()
                      ? "Waiting for Very. Come back here when you’re done."
                      : USE_THE_APP}
                </span>
              </ModalDescription>
            </Show>
          </ModalHeader>
          <Show when={scanWithPhone() && props.qr}>
            <div
              data-very-verifier-panel
              class="mx-auto w-full max-w-88 rounded-lg bg-white p-2"
            >
              <img
                src={props.qr}
                width="336"
                height="336"
                alt="Scan with Very to verify this claim"
                class="block aspect-square h-auto w-full"
              />
            </div>
          </Show>
          <div class="flex w-full flex-col gap-2">
            <Show when={isOpening() || waiting() || scanWithPhone() ? null : safeLaunchUrl()}>
              {(href) => {
                const native = () => isNativeVerifierScheme(href());
                return (
                  <a
                    href={href()}
                    target={native() ? undefined : "_blank"}
                    rel={native() ? undefined : "noopener noreferrer"}
                    onClick={() => {
                      // The page notices by itself when the app opened over it.
                      if (!native()) props.onOpenVerifier?.();
                    }}
                    class={cn(
                      buttonVariants(),
                      "inline-flex h-12 w-full items-center justify-center",
                    )}
                  >
                    Open Very
                  </a>
                );
              }}
            </Show>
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
              variant="outline"
              class="h-12 w-full"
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
