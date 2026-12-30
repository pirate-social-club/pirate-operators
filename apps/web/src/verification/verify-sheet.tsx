import { Show } from "solid-js";
import {
  Button,
  IconButton,
  IconX,
  Modal,
  ModalContent,
  cn,
} from "../design-system.ts";
import { liveStatusLocaleAttrs } from "../live-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import type { VerifierAppStore } from "../lib/verifier-device.ts";
import { STORES, StoreButtons, StoreCode, StoreLink } from "./get-app.tsx";
import { HumanCheckBody, ScanCode, type HumanCheckMark } from "./human-check.tsx";
import { humanCheckMessage, type HumanCheckKey } from "./human-check-locale.ts";
import { verifyMessage, type VerifyKey } from "./verify-sheet-locale.ts";

export type VerifyDevice = "desktop" | "iphone" | "android";
export type VerifyMethod = "palm" | "id";
export type VerifyState =
  | { readonly step: "start" }
  | { readonly step: "scan" | "waiting" | "linked"; readonly method: VerifyMethod }
  | { readonly step: "unchecked" | "expired" }
  /** Phone only: Very.org was asked to open, and this page stayed in view. */
  | { readonly step: "notOpened"; readonly method: "palm" };

export interface VerifySheetProps {
  readonly state: VerifyState;
  readonly device: VerifyDevice;
  /** Desktop only: the code a phone or the Very app scans. */
  readonly qrSrc?: string;
  readonly locale?: LocaleCode;
  readonly onCloseAutoFocus?: (event: Event) => void;
  readonly onChoose: (method: VerifyMethod) => void;
  /** "Open Very.org app", "Open ZKPassport" or, on iPhone, "Continue". */
  readonly onOpenApp: (method: VerifyMethod) => void;
  /** With it, a palm scan also leads to the Very.org app in the stores. */
  readonly onGetApp?: (store: VerifierAppStore) => void;
  /** Desktop only: the store whose code stands in place of the scan's. */
  readonly gettingApp?: VerifierAppStore | null;
  /** Phone only: shows the QR code so a second phone can scan it. */
  readonly showingCode?: boolean;
  readonly onShowCode?: () => void;
  readonly onBack: () => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}

/**
 * Paper Parts/Verification/VerifySheet: the one sheet for every human check.
 * A bottom sheet on a phone, a dialog on a computer. It shows the state it is
 * given and reports each action; it talks to no service and keeps no time.
 */
export function VerifySheet(props: VerifySheetProps) {
  const phone = () => props.device !== "desktop";
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: VerifyKey, values?: Record<string, string>) => verifyMessage(locale(), key, values);
  const method = () => ("method" in props.state ? props.state.method : undefined);
  const h = (key: HumanCheckKey, values?: Record<string, string>) => humanCheckMessage(locale(), key, values);
  const palm = () => method() === "palm";
  const showingPhoneCode = () => phone() && palm() && props.state.step === "scan" && !!props.showingCode;
  const getsApp = () => !!props.onGetApp && palm() && props.state.step === "scan" && !showingPhoneCode();
  const store = () => (getsApp() && !phone() ? props.gettingApp : null);
  const view = (): { mark?: HumanCheckMark; title: string; line?: string } => {
    const app = store();
    if (app) return { title: h(STORES[app].view.title), line: h(STORES[app].view.line) };
    switch (props.state.step) {
      case "notOpened": return { mark: "warning", title: h("notOpened"), line: h("haveApp") };
      case "start": return { mark: "scan", title: h("title"), line: t("start") };
      case "scan":
        return phone() && !showingPhoneCode()
          ? { mark: palm() ? "palm" : "scan", title: h(palm() ? "scanPalm" : "title"), line: palm() ? h("uniqueHuman") : t("haveId") }
          : { title: h(palm() ? "scanPalm" : "title"), line: palm() ? h("uniqueHuman") : t("scanWithPhoneHaveId") };
      case "waiting": return { mark: "waiting", title: h("waiting", { app: palm() ? "Very.org" : "ZKPassport" }) };
      case "unchecked": return { mark: "failed", title: h("unchecked") };
      case "expired": return { mark: "late", title: h(phone() ? "timedOut" : "codeExpired") };
      case "linked": return { mark: "failed", title: h(palm() ? "palmUsed" : "idUsed"), line: h("linked") };
    }
  };
  const openLabel = () => palm() ? h("openVery")
    : t(props.device === "iphone" ? "continue" : "openZkPassport");

  return (
    <Modal open forceMobile={phone()} onOpenChange={(open) => { if (!open) props.onClose(); }}>
      <ModalContent
        mobileSide="bottom"
        hideCloseButton
        dir={attrs().dir}
        onCloseAutoFocus={props.onCloseAutoFocus}
        class={cn(
          "block max-h-[90dvh] overflow-y-auto bg-card",
          phone()
            ? "px-5 pt-3 pb-[calc(1.25rem+env(safe-area-inset-bottom))]"
            : "w-[min(100%-2rem,27rem)] max-w-[27rem] p-5",
        )}
      >
        <div lang={attrs().lang} class="flex flex-col gap-4">
          <Show when={phone()}>
            <div aria-hidden="true" class="mx-auto h-1.5 w-12 rounded-full bg-border" />
          </Show>
          <HumanCheckBody
            step={`${props.state.step}:${method() ?? ""}:${store() ?? ""}:${showingPhoneCode() ? "code" : ""}`}
            mark={view().mark}
            title={view().title}
            line={view().line}
            code={
              <Show when={props.state.step === "scan" && (!phone() || showingPhoneCode())}>
                <Show when={store()} fallback={<ScanCode
                  src={props.qrSrc}
                  alt={t(palm() ? "palmCode" : "idCode")}
                  loading={h("loadingCode")}
                  caption={palm() ? h("scanWithApp") : undefined}
                />}>
                  {(app) => <StoreCode locale={locale()} store={app()} />}
                </Show>
              </Show>
            }
          >
            <Show when={props.state.step === "start"}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onChoose("palm")}>
                {t("scanPalm")}
              </Button>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onChoose("id")}>
                {t("scanId")}
              </Button>
            </Show>
            <Show when={props.state.step === "scan" && phone() && !showingPhoneCode()}>
              <Button class="w-full" size="lg" onClick={() => props.onOpenApp(method()!)}>
                {openLabel()}
              </Button>
            </Show>
            <Show when={props.state.step === "notOpened"}>
              <StoreLink locale={locale()} main onGetApp={props.onGetApp} />
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onOpenApp("palm")}>
                {h("openAgain")}
              </Button>
            </Show>
            <Show when={getsApp() && phone()}>
              <StoreLink locale={locale()} onGetApp={props.onGetApp} />
            </Show>
            <Show when={props.state.step === "scan" && phone() && palm() && !showingPhoneCode() && props.onShowCode}>
              <Button class="w-full text-muted-foreground" size="sm" variant="ghost" onClick={() => props.onShowCode?.()}>
                {h("scanOtherPhone")}
              </Button>
            </Show>
            <Show when={getsApp() && !phone() && !store()}>
              <StoreButtons locale={locale()} onGetApp={props.onGetApp} />
            </Show>
            <Show when={props.state.step === "unchecked" || props.state.step === "expired"}>
              <Button class="w-full" size="lg" onClick={() => props.onRetry()}>{h("tryAgain")}</Button>
            </Show>
            <Show when={["scan", "notOpened", "unchecked", "expired"].includes(props.state.step)}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onBack()}>
                {h("back")}
              </Button>
            </Show>
            <Show when={props.state.step === "waiting"}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onCancel()}>
                {h("cancel")}
              </Button>
            </Show>
            <Show when={props.state.step === "linked"}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onClose()}>
                {h("close")}
              </Button>
            </Show>
          </HumanCheckBody>
          {/* Last in the order, so focus starts on the first choice. */}
          <Show when={!phone()}>
            <IconButton
              aria-label={h("close")}
              class="absolute end-3.5 top-3.5"
              onClick={() => props.onClose()}
              variant="ghost"
            >
              <IconX class="size-5" />
            </IconButton>
          </Show>
        </div>
      </ModalContent>
    </Modal>
  );
}
