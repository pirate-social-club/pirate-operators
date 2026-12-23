import { createEffect, Show } from "solid-js";
import {
  Button,
  IconButton,
  IconX,
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  cn,
} from "../design-system.ts";
import { liveStatusLocaleAttrs } from "../live-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import { verifyMessage, type VerifyKey } from "./verify-sheet-locale.ts";

export type VerifyDevice = "desktop" | "iphone" | "android";
export type VerifyMethod = "palm" | "id";
export type VerifyState =
  | { readonly step: "start" }
  | { readonly step: "scan" | "waiting" | "linked"; readonly method: VerifyMethod }
  | { readonly step: "unchecked" | "expired" };

export interface VerifySheetProps {
  readonly state: VerifyState;
  readonly device: VerifyDevice;
  /** Desktop only: the code a phone or the Very app scans. */
  readonly qrSrc?: string;
  readonly locale?: LocaleCode;
  readonly onCloseAutoFocus?: (event: Event) => void;
  readonly onChoose: (method: VerifyMethod) => void;
  /** "Open Very", "Open ZKPassport" or, on iPhone, "Continue". */
  readonly onOpenApp: (method: VerifyMethod) => void;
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
  const failed = () => ["unchecked", "expired", "linked"].includes(props.state.step);
  const line = () => {
    switch (props.state.step) {
      case "start": return t("start");
      case "scan":
        return method() === "palm" ? t("usePalmApp") : t(phone() ? "haveId" : "scanWithPhoneHaveId");
      case "waiting": return t("waiting", { app: method() === "palm" ? "Very" : "ZKPassport" });
      case "unchecked": return t("unchecked");
      case "expired": return t("expired");
      case "linked": return t(method() === "palm" ? "palmLinked" : "idLinked");
    }
  };
  const openLabel = () => method() === "palm" ? t("openVery")
    : t(props.device === "iphone" ? "continue" : "openZkPassport");

  // The button just used leaves with its step. Keep the keyboard in the sheet.
  let footer: HTMLDivElement | undefined;
  let shown: string | undefined;
  createEffect(
    () => `${props.state.step}:${method() ?? ""}`,
    (step) => {
      const changed = shown !== undefined && shown !== step;
      shown = step;
      if (changed) queueMicrotask(() => footer?.querySelector("button")?.focus());
    },
  );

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
        <div lang={attrs().lang}>
          <Show when={phone()}>
            <div aria-hidden="true" class="mx-auto mb-3 h-1.5 w-12 rounded-full bg-border" />
          </Show>
          <ModalHeader class={cn("space-y-0 text-start", phone() ? "gap-2 pe-0" : "gap-1.5 pe-10")}>
            <ModalTitle variant="h2" class={phone() ? "text-[22px] leading-7" : "text-[26px] leading-8"}>
              {t("title")}
            </ModalTitle>
            <ModalDescription class={cn("text-[15px] leading-[22px]", failed() && "text-destructive-text")}>
              {/* A failure interrupts. The quieter region stays, so later lines are still announced. */}
              <span role="status">{failed() ? "" : line()}</span>
              <Show when={failed()}>
                <span role="alert">{line()}</span>
              </Show>
            </ModalDescription>
          </ModalHeader>
          <Show when={!phone() && props.state.step === "scan" && props.qrSrc}>
            <img
              src={props.qrSrc}
              width="116"
              height="116"
              alt={t(method() === "palm" ? "palmCode" : "idCode")}
              class="mx-auto my-3.5 block size-[116px] rounded-lg bg-white"
            />
          </Show>
          <div
            ref={(element) => { footer = element; }}
            class="mt-4 flex flex-col gap-2 border-t border-border-soft pt-3"
          >
            <Show when={props.state.step === "start"}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onChoose("palm")}>
                {t("scanPalm")}
              </Button>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onChoose("id")}>
                {t("scanId")}
              </Button>
            </Show>
            <Show when={props.state.step === "scan" && phone()}>
              <Button class="w-full" size="lg" onClick={() => props.onOpenApp(method()!)}>
                {openLabel()}
              </Button>
            </Show>
            <Show when={props.state.step === "unchecked" || props.state.step === "expired"}>
              <Button class="w-full" size="lg" onClick={() => props.onRetry()}>{t("tryAgain")}</Button>
            </Show>
            <Show when={props.state.step !== "start" && props.state.step !== "waiting"}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onBack()}>
                {t("back")}
              </Button>
            </Show>
            <Show when={props.state.step === "waiting"}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onCancel()}>
                {t("cancel")}
              </Button>
            </Show>
            {/* A computer closes with the X alone. */}
            <Show when={props.state.step === "linked" && phone()}>
              <Button class="w-full" size="lg" variant="outline" onClick={() => props.onClose()}>
                {t("close")}
              </Button>
            </Show>
          </div>
          {/* Last in the order, so focus starts on the first choice. */}
          <Show when={!phone()}>
            <IconButton
              aria-label={t("close")}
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
