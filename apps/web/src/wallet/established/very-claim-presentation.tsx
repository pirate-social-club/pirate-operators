// The human check before a claim, as Paper Parts/Verification/VerifySheet draws it:
// - VeryClaimPrompt: before there is a code, and after one that ended.
// - VeryClaimPresentation: while a code is open. A phone waits for Very, or offers
//   to open it. A computer shows the QR code; app links stay on phones and tablets.
// Each answer of the check has its own heading. A check that got no answer is not
// one: the controller asks again by itself, and speaks after the fifth.
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type { VerificationIntent } from "../../../../../packages/rewards/contracts.ts";
import {
  Button,
  buttonVariants,
  cn,
  Modal,
  ModalContent,
} from "../../design-system.ts";
import { deviceRunsVerifierApp } from "../../lib/verifier-device.ts";
import { liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { HumanCheckBody, ScanCode, type HumanCheckMark } from "../../verification/human-check.tsx";
import { humanCheckMessage, type HumanCheckKey } from "../../verification/human-check-locale.ts";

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

/** Why the check stopped. `noCode`: no code came, so Very could not open.
 * `tooSoon`: the account has to wait, and the check goes on by itself. */
export type ScanProblem = "unchecked" | "timedOut" | "linked" | "noCode" | "tooSoon";

type View = {
  step: string;
  mark?: HumanCheckMark;
  title: HumanCheckKey;
  line?: HumanCheckKey;
  /** The label of the main button, where it asks for a new scan or check. */
  action?: HumanCheckKey;
};

function CheckSheet(props: {
  locale: LocaleCode;
  state: string;
  route?: string;
  onCancel: () => void;
  children: JSX.Element;
}) {
  const attrs = () => liveStatusLocaleAttrs(props.locale);
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <ModalContent
        mobileSide="bottom"
        hideCloseButtonOnMobile
        dir={attrs().dir}
        class="flex max-h-[90dvh] w-full flex-col overflow-y-auto px-5 pb-6 pt-4 md:max-w-[480px] md:p-6"
      >
        <section
          data-route-path={props.route}
          data-claim-sheet-state={props.state}
          lang={attrs().lang}
          class="flex w-full flex-col gap-4 md:gap-5"
        >
          <div
            aria-hidden="true"
            class="mx-auto h-1 w-12 shrink-0 rounded-full bg-muted md:hidden"
          />
          {props.children}
        </section>
      </ModalContent>
    </Modal>
  );
}

export function VeryClaimPrompt(props: {
  problem?: ScanProblem | null;
  /** What the server said about a code that it refused to give. */
  notice?: string;
  noticeLang?: string;
  noticeDir?: "ltr" | "rtl";
  locale?: LocaleCode;
  busy: boolean;
  onScanPalm: () => void;
  onCancel: () => void;
}) {
  const locale = () => props.locale ?? "en";
  const t = (key: HumanCheckKey, values?: Record<string, string>) =>
    humanCheckMessage(locale(), key, values);
  const phone = deviceRunsVerifierApp();
  const view = (): View => {
    switch (props.problem) {
      case "linked":
        return { step: "linked", mark: "failed", title: "palmUsed", line: "linked", action: "scanAgain" };
      case "timedOut":
        return phone
          ? { step: "timedOut", mark: "late", title: "timedOut", action: "tryAgain" }
          : { step: "timedOut", mark: "late", title: "codeExpired", action: "newCode" };
      case "unchecked":
        return { step: "unchecked", mark: "failed", title: "unchecked", action: "tryAgain" };
      case "noCode":
        return phone
          ? { step: "noCode", mark: "warning", title: "notOpened", action: "openVery" }
          : { step: "noCode", mark: "warning", title: "codeUnavailable", action: "newCode" };
      case "tooSoon":
        return { step: "refused", mark: "late", title: "title" };
    }
    if (props.notice)
      return phone
        ? { step: "refused", mark: "failed", title: "unchecked", action: "tryAgain" }
        : { step: "refused", mark: "failed", title: "codeUnavailable", action: "newCode" };
    if (!phone)
      return { step: "code", title: "title", line: "scanWithPhone", ...(props.busy ? {} : { action: "newCode" }) };
    return props.busy
      ? { step: "waiting", mark: "waiting", title: "waiting" }
      : { step: "start", mark: "scan", title: "title", line: "usePalmApp", action: "openVery" };
  };
  const refused = () => view().step === "refused";
  return (
    <CheckSheet
      locale={locale()}
      state={props.problem === "linked" ? "linked" : phone ? "prompt" : "code"}
      onCancel={props.onCancel}
    >
      <HumanCheckBody
        step={view().step}
        mark={view().mark}
        title={t(view().title, { app: "Very" })}
        line={refused() ? props.notice : view().line && t(view().line!)}
        lineLang={refused() ? props.noticeLang : undefined}
        lineDir={refused() ? props.noticeDir : undefined}
        code={
          <Show when={view().step === "code" && props.busy}>
            <ScanCode alt="" loading={t("loadingCode")} />
          </Show>
        }
      >
        <Show when={view().action}>
          {(action) => (
            <Button
              type="button"
              class="h-12 w-full"
              disabled={props.busy}
              onClick={props.onScanPalm}
            >
              {t(action())}
            </Button>
          )}
        </Show>
        <Button
          type="button"
          variant="outline"
          class="h-12 w-full"
          onClick={props.onCancel}
        >
          {t("cancel")}
        </Button>
      </HumanCheckBody>
    </CheckSheet>
  );
}

export function VeryClaimPresentation(props: {
  intent: VerificationIntent;
  qr: string;
  locale?: LocaleCode;
  busy: boolean;
  /** Five checks in a row got no answer, and no other one is planned. */
  retrying: boolean;
  verifierOpened?: boolean;
  /** Very was asked to open, and nothing opened. */
  notOpened?: boolean;
  /** Native: an app link, which may lead nowhere. */
  onOpenVerifier?: (native: boolean) => void;
  onCheck: () => void;
  onCancel: () => void;
}) {
  const locale = () => props.locale ?? "en";
  const t = (key: HumanCheckKey, values?: Record<string, string>) =>
    humanCheckMessage(locale(), key, values);
  const safeLaunchUrl = () => safeVerifierLaunchUrl(props.intent.launch_url);
  const state = () => {
    if (props.retrying) return "failed";
    // A computer cannot see the scan begin, so it only shows the code.
    if (safeLaunchUrl() && !deviceRunsVerifierApp()) return "code";
    return props.verifierOpened !== false || !safeLaunchUrl() ? "waiting" : "ready";
  };
  const view = (): View => {
    switch (state()) {
      case "failed":
        return { step: "failed", mark: "failed", title: "unchecked" };
      case "code":
        return { step: "code", title: "title", line: "scanWithPhone" };
      case "waiting":
        return { step: "waiting", mark: "waiting", title: "waiting" };
      default:
        return props.notOpened
          ? { step: "notOpened", mark: "warning", title: "notOpened" }
          : { step: "ready", mark: "scan", title: "title", line: "usePalmApp" };
    }
  };
  return (
    <CheckSheet
      locale={locale()}
      route="/verify/very"
      state={state() === "code" ? "ready" : state()}
      onCancel={props.onCancel}
    >
      <HumanCheckBody
        step={view().step}
        mark={view().mark}
        title={t(view().title, { app: "Very" })}
        line={view().line && t(view().line!)}
        code={
          <Show when={state() === "code"}>
            <ScanCode src={props.qr} alt={t("codeAlt")} loading={t("loadingCode")} />
          </Show>
        }
      >
        <Show when={state() === "ready" ? safeLaunchUrl() : null}>
          {(href) => {
            const native = () => isNativeVerifierScheme(href());
            return (
              <a
                href={href()}
                target={native() ? undefined : "_blank"}
                rel={native() ? undefined : "noopener noreferrer"}
                onClick={() => props.onOpenVerifier?.(native())}
                class={cn(
                  buttonVariants(),
                  "inline-flex h-12 w-full items-center justify-center",
                )}
              >
                {t("openVery")}
              </a>
            );
          }}
        </Show>
        <Show when={state() === "failed"}>
          <Button
            type="button"
            class="h-12 w-full"
            disabled={props.busy}
            onClick={props.onCheck}
          >
            {t("tryAgain")}
          </Button>
        </Show>
        <Button
          type="button"
          variant="outline"
          class="h-12 w-full"
          onClick={props.onCancel}
        >
          {t("cancel")}
        </Button>
      </HumanCheckBody>
    </CheckSheet>
  );
}
