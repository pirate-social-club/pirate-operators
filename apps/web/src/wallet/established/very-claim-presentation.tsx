// The human check before a claim, as Paper Parts/Verification/VerifySheet draws it:
// - VeryClaimPrompt: before there is a code, and after one that ended.
// - VeryClaimPresentation: while a code is open. A phone waits for Very, or offers
//   to open it. A computer shows the QR code; app links stay on phones and tablets.
// Both lead to the app: a phone to its store, a computer to a code of Very's page.
// Each answer of the check has its own heading. A check that got no answer is not
// one: the controller asks again by itself, and speaks after the fifth.
import type { JSX } from "@solidjs/web";
import { createSignal, Match, onSettled, Show, Switch } from "solid-js";
import QRCode from "qrcode";
import type { VerificationIntent } from "../../../../../packages/rewards/contracts.ts";
import {
  Button,
  buttonVariants,
  cn,
  IconButton,
  IconX,
  Modal,
  ModalContent,
} from "../../design-system.ts";
import {
  deviceRunsVerifierApp,
  VERIFIER_APP_DOWNLOAD_URL,
  VERIFIER_APP_STORE_URLS,
  verifierAppStore,
} from "../../lib/verifier-device.ts";
import { liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { HumanCheckBody, ScanCode, type HumanCheckMark } from "../../verification/human-check.tsx";
import { StoreLogo } from "../../ui/store-logos.tsx";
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
        hideCloseButton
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
          {/* Last in the order, so focus starts on the first button. */}
          <IconButton
            aria-label={humanCheckMessage(props.locale, "close")}
            class="absolute end-3.5 top-3.5"
            onClick={() => props.onCancel()}
            variant="ghost"
          >
            <IconX class="size-5" />
          </IconButton>
        </section>
      </ModalContent>
    </Modal>
  );
}

/** Opens outside the app, and the opened page gets no hold on this one. */
function StoreLink(props: { locale: LocaleCode; main?: boolean; onGetApp?: () => void }) {
  const store = verifierAppStore();
  return (
    <a
      href={VERIFIER_APP_STORE_URLS[store]}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => props.onGetApp?.()}
      class={cn(
        buttonVariants({ variant: props.main ? "default" : "outline" }),
        "inline-flex h-12 w-full items-center justify-center",
      )}
    >
      <StoreLogo store={store} />
      {humanCheckMessage(props.locale, store === "apple" ? "getOnApple" : "getOnGoogle")}
    </a>
  );
}

/** Only on a computer, where the app is for another device. */
function GetAppButton(props: { locale: LocaleCode; onGetApp?: () => void }) {
  return (
    <Button type="button" variant="outline" class="h-12 w-full" onClick={() => props.onGetApp?.()}>
      <span aria-hidden="true" class="inline-flex gap-3">
        <StoreLogo store="apple" />
        <StoreLogo store="google" />
      </span>
      {humanCheckMessage(props.locale, "getApp")}
    </Button>
  );
}

/** Only on a computer: a phone scans this one with its camera to get the app. */
function AppCode(props: { locale: LocaleCode }) {
  const [src, setSrc] = createSignal("");
  const t = (key: HumanCheckKey) => humanCheckMessage(props.locale, key);
  onSettled(() => {
    void QRCode.toDataURL(VERIFIER_APP_DOWNLOAD_URL, { width: 672, margin: 2 }).then(setSrc);
  });
  return (
    <ScanCode
      src={src()}
      alt={t("getVeryApp")}
      loading={t("loadingCode")}
      caption={t("scanWithCamera")}
    />
  );
}

function HasAppButton(props: { locale: LocaleCode; onHasApp?: () => void }) {
  return (
    <Button type="button" variant="outline" class="h-12 w-full" onClick={() => props.onHasApp?.()}>
      {humanCheckMessage(props.locale, "hasApp")}
    </Button>
  );
}

const APP_CODE: View = { step: "getApp", title: "getVeryApp", line: "forPhones" };

type GetAppProps = {
  /** The member went to get the app and has not come back for the scan. */
  gettingApp?: boolean;
  onGetApp?: () => void;
  onHasApp?: () => void;
};

export function VeryClaimPrompt(props: GetAppProps & {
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
    if (!phone && props.gettingApp && !props.problem) return APP_CODE;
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
      return { step: "code", title: "scanPalm", line: "uniqueHuman", ...(props.busy ? {} : { action: "newCode" }) };
    return props.busy
      ? { step: "waiting", mark: "waiting", title: "waiting" }
      : { step: "start", mark: "palm", title: "scanPalm", line: "uniqueHuman", action: "openVery" };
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
        title={t(view().title, { app: "Very.org" })}
        line={refused() ? props.notice : view().line && t(view().line!)}
        lineLang={refused() ? props.noticeLang : undefined}
        lineDir={refused() ? props.noticeDir : undefined}
        code={
          <>
            <Show when={view().step === "code" && props.busy}>
              <ScanCode alt="" loading={t("loadingCode")} caption={t("scanWithApp")} />
            </Show>
            <Show when={view().step === "getApp"}><AppCode locale={locale()} /></Show>
          </>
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
        <Switch fallback={
          <Button
            type="button"
            variant="outline"
            class="h-12 w-full"
            onClick={props.onCancel}
          >
            {t("cancel")}
          </Button>
        }>
          <Match when={view().step === "start"}>
            <StoreLink locale={locale()} onGetApp={props.onGetApp} />
          </Match>
          <Match when={view().step === "code"}>
            <GetAppButton locale={locale()} onGetApp={props.onGetApp} />
          </Match>
          <Match when={view().step === "getApp"}>
            <HasAppButton locale={locale()} onHasApp={props.onHasApp} />
          </Match>
        </Switch>
      </HumanCheckBody>
    </CheckSheet>
  );
}

export function VeryClaimPresentation(props: GetAppProps & {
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
  onOpenVerifier?: (native: boolean, event: Event) => void;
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
        return props.gettingApp
          ? APP_CODE
          : { step: "code", title: "scanPalm", line: "uniqueHuman" };
      case "waiting":
        return { step: "waiting", mark: "waiting", title: "waiting" };
      default:
        return props.notOpened
          ? { step: "notOpened", mark: "warning", title: "notOpened", line: "haveApp" }
          : { step: "ready", mark: "palm", title: "scanPalm", line: "uniqueHuman" };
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
        title={t(view().title, { app: "Very.org" })}
        line={view().line && t(view().line!)}
        code={
          <>
            <Show when={view().step === "code"}>
              <ScanCode src={props.qr} alt={t("codeAlt")} loading={t("loadingCode")} caption={t("scanWithApp")} />
            </Show>
            <Show when={view().step === "getApp"}><AppCode locale={locale()} /></Show>
          </>
        }
      >
        <Show when={view().step === "notOpened"}>
          <StoreLink locale={locale()} main onGetApp={props.onGetApp} />
        </Show>
        <Show when={state() === "ready" ? safeLaunchUrl() : null}>
          {(href) => {
            const native = () => isNativeVerifierScheme(href());
            return (
              <a
                href={href()}
                target={native() ? undefined : "_blank"}
                rel={native() ? undefined : "noopener noreferrer"}
                onClick={(event) => props.onOpenVerifier?.(native(), event)}
                class={cn(
                  buttonVariants({ variant: view().step === "notOpened" ? "outline" : "default" }),
                  "inline-flex h-12 w-full items-center justify-center",
                )}
              >
                {t(view().step === "notOpened" ? "openAgain" : "openVery")}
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
        <Switch fallback={
          <Button
            type="button"
            variant="outline"
            class="h-12 w-full"
            onClick={props.onCancel}
          >
            {t("cancel")}
          </Button>
        }>
          <Match when={view().step === "ready"}>
            <StoreLink locale={locale()} onGetApp={props.onGetApp} />
          </Match>
          <Match when={view().step === "notOpened"}>{null}</Match>
          <Match when={view().step === "code"}>
            <GetAppButton locale={locale()} onGetApp={props.onGetApp} />
          </Match>
          <Match when={view().step === "getApp"}>
            <HasAppButton locale={locale()} onHasApp={props.onHasApp} />
          </Match>
        </Switch>
      </HumanCheckBody>
    </CheckSheet>
  );
}
