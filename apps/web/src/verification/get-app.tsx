// Getting the Very.org app in the middle of a palm scan, for a prize as for a vote:
// a phone goes to its store, a computer shows a code for each store.
import { createSignal, onSettled } from "solid-js";
import { Button, buttonVariants, cn } from "../design-system.ts";
import {
  VERIFIER_APP_STORE_URLS,
  verifierAppStore,
  type VerifierAppStore,
} from "../lib/verifier-device.ts";
import type { LocaleCode } from "../locale.ts";
import { StoreLogo } from "../ui/store-logos.tsx";
import { ScanCode } from "./human-check.tsx";
import { humanCheckMessage, type HumanCheckKey } from "./human-check-locale.ts";

export type GetAppProps = {
  /** The store that the member went to, until they come back for the scan. */
  gettingApp?: VerifierAppStore | null;
  onGetApp?: (store: VerifierAppStore) => void;
  onBack?: () => void;
};

/** Opens outside the app, and the opened page gets no hold on this one. */
export function StoreLink(props: GetAppProps & { locale: LocaleCode; main?: boolean }) {
  const store = verifierAppStore();
  return (
    <a
      href={VERIFIER_APP_STORE_URLS[store]}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => props.onGetApp?.(store)}
      class={cn(
        buttonVariants({ variant: props.main ? "default" : "outline" }),
        "inline-flex h-12 w-full items-center justify-center",
      )}
    >
      <StoreLogo store={store} />
      {humanCheckMessage(props.locale, "downloadApp")}
    </a>
  );
}

export const STORES = {
  apple: {
    button: "downloadForApple",
    view: { step: "getApple", title: "downloadApp", line: "veryForApple" },
    caption: "scanWithIphone",
  },
  google: {
    button: "downloadForGoogle",
    view: { step: "getGoogle", title: "downloadApp", line: "veryForGoogle" },
    caption: "scanWithCamera",
  },
} as const satisfies Record<
  VerifierAppStore,
  { button: HumanCheckKey; view: { step: string; title: HumanCheckKey; line: HumanCheckKey }; caption: HumanCheckKey }
>;

/** Only on a computer, where the app is for another device: one for each store. */
export function StoreButtons(props: GetAppProps & { locale: LocaleCode }) {
  const button = (store: VerifierAppStore) => (
    <Button
      type="button"
      variant="outline"
      class="h-12 w-full px-2"
      aria-label={humanCheckMessage(props.locale, STORES[store].button)}
      onClick={() => props.onGetApp?.(store)}
    >
      <StoreLogo store={store} />
      {humanCheckMessage(props.locale, "downloadApp")}
    </Button>
  );
  return (
    <div class="grid grid-cols-2 gap-2">
      {button("apple")}
      {button("google")}
    </div>
  );
}

/** Only on a computer: a phone scans this one with its camera to get the app. */
export function StoreCode(props: { locale: LocaleCode; store: VerifierAppStore }) {
  const [src, setSrc] = createSignal("");
  const t = (key: HumanCheckKey) => humanCheckMessage(props.locale, key);
  onSettled(() => {
    void import("qrcode").then(({ default: QRCode }) =>
      QRCode.toDataURL(VERIFIER_APP_STORE_URLS[props.store], { width: 672, margin: 2 })).then(setSrc);
  });
  return (
    <ScanCode
      src={src()}
      alt={t(STORES[props.store].button)}
      loading={t("loadingCode")}
      caption={t(STORES[props.store].caption)}
    />
  );
}
