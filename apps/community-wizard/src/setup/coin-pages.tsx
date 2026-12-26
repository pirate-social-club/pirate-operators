// Community coin setup and Settings pages. Reference: Paper board a2E8K
// (Flows/Rewards/Coin). Pure display components taking plain props with English
// and Arabic copy. Never renders an example QR code or sample picture unless
// explicitly passed by Storybook.
import { Show, createEffect, createSignal, createUniqueId } from "solid-js";
import {
  Button,
  IconCamera,
  IconWarningCircle,
  Input,
  Skeleton,
  Spinner,
  Switch,
  cn,
} from "../design-system.ts";
import {
  coinMessage,
  formatCoinLabel,
  type CoinLocale,
} from "./coin-locale.ts";
import type { CoinDeliverySummary } from "../../../../deploy/linux/community-coin-storage.ts";
import type { Web2CoinHoldReason } from "../../server/web2-coin-upkeep.ts";
import {
  coinUpkeepMessage,
  formatCoinChainSummary,
} from "./coin-upkeep-locale.ts";
import type { CoinReconcileResult } from "./coin-upkeep-page.tsx";
import { AddressFact, SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { backupCopyTime } from "./settings-values.ts";
import { ApprovalSummary } from "./setup-pages.tsx";
import {
  CopyButton,
  SetupAction,
  SetupAlert,
  SetupErrorCode,
  SetupField,
  SetupHeading,
  SetupShell,
  createClipboardCopy,
  isArabic,
  type RailStep,
} from "./setup-shell.tsx";
import { StateText } from "./setup-states.tsx";

export const COIN_SETUP_STEPS: readonly RailStep[] = [
  "name",
  "storage",
  "addresses",
  "usernames",
  "speech",
  "telegram",
  "coin",
  "approve",
];

function resolveLocale(locale?: CoinLocale): CoinLocale {
  return locale ?? (isArabic() ? "ar" : "en");
}

function shortAddress(address: string): string {
  return address.length <= 16
    ? address
    : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function coinInitialsSvg(initials: string): string {
  const safe = initials.replace(/[<>&"]/g, "");
  // Render initials as a decorative SVG data URL so no DOM text node appears
  // inside the picture-upload button (avoids axe label-content-name-mismatch).
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80">` +
    `<rect width="80" height="80" fill="#272c35"/>` +
    `<text x="40" y="42" text-anchor="middle" dominant-baseline="central" ` +
    `fill="#f4f5f7" font-family="system-ui, -apple-system, sans-serif" ` +
    `font-size="28" font-weight="700">${safe}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function CoinPicture(props: {
  src?: string;
  symbol: string;
  size: "md" | "lg";
}) {
  const [broken, setBroken] = createSignal(false);
  createEffect(
    () => props.src,
    () => {
      setBroken(false);
    },
  );
  const sizeClass = () => (props.size === "lg" ? "size-20" : "size-11");
  const initials = () => (props.symbol.trim() || "C").slice(0, 2).toUpperCase();
  const visibleSrc = () => (props.src && !broken() ? props.src : undefined);
  return (
    <span
      class={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-border-soft bg-secondary",
        sizeClass(),
      )}
    >
      <Show
        when={visibleSrc()}
        fallback={
          <img
            alt=""
            class="size-full object-cover"
            src={coinInitialsSvg(initials())}
          />
        }
      >
        {(src) => (
          <img
            alt=""
            class="size-full object-cover"
            onError={() => setBroken(true)}
            src={src()}
          />
        )}
      </Show>
    </span>
  );
}

export const YOUR_COIN_ERRORS = {
  nameEmpty: "Enter a name.",
  nameLong: "Use up to 40 characters.",
  symbolInvalid: "2 to 10 letters or numbers.",
} as const;

export interface YourCoinPageProps {
  name: string;
  symbol: string;
  pictureSrc?: string;
  pictureError?: string;
  nameError?: "empty" | "long";
  symbolError?: "invalid";
  busy?: boolean;
  disabled?: boolean;
  /** Rail step when shown during initial setup; pass false for centered Settings layout. */
  step?: RailStep | false;
  locale?: CoinLocale;
  onNameInput?: (value: string) => void;
  onSymbolInput?: (value: string) => void;
  onChoosePicture?: (file: File) => void;
  onRemovePicture?: () => void;
  onBack?: () => void;
  onSkip?: () => void;
  onContinue?: () => void;
}

export function YourCoinPage(props: YourCoinPageProps) {
  let fileInput: HTMLInputElement | undefined;
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  const shellStep = () => (props.step === false ? undefined : props.step ?? "coin");
  return (
    <SetupShell step={shellStep()}>
      <div
        class="flex flex-col gap-5 lg:gap-7"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          line={coinMessage(loc(), "yourCoinLine")}
          onBack={props.onBack}
          title={coinMessage(loc(), "yourCoinTitle")}
        />
        <div class="flex flex-col items-start gap-2">
          <div class="flex items-center gap-4">
            <button
              aria-label={coinMessage(loc(), "choosePicture")}
              class="relative block cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              disabled={props.busy}
              onClick={() => fileInput?.click()}
              type="button"
            >
              <CoinPicture
                size="lg"
                src={props.pictureSrc}
                symbol={props.symbol}
              />
              <span
                aria-hidden="true"
                class="absolute -bottom-0.5 -end-0.5 grid size-7 place-items-center rounded-full border-2 border-background bg-secondary text-foreground"
              >
                <IconCamera class="size-4" />
              </span>
            </button>
            <Show when={props.pictureSrc ? props.onRemovePicture : undefined}>
              {(remove) => (
                <button
                  class="cursor-pointer text-sm font-medium text-primary-text hover:underline"
                  disabled={props.busy}
                  onClick={() => remove()()}
                  type="button"
                >
                  {coinMessage(loc(), "removePicture")}
                </button>
              )}
            </Show>
          </div>
          <input
            accept="image/jpeg,image/png,image/webp"
            aria-label={coinMessage(loc(), "uploadPicture")}
            class="sr-only"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) props.onChoosePicture?.(file);
            }}
            ref={(el) => {
              fileInput = el;
            }}
            tabindex={-1}
            type="file"
          />
          <Show when={props.pictureError}>
            {(err) => (
              <p class="text-sm leading-5 text-destructive-text" role="alert">
                {err()}
              </p>
            )}
          </Show>
        </div>
        <SetupField
          disabled={props.busy}
          error={
            props.nameError === "empty"
              ? coinMessage(loc(), "nameEmpty")
              : props.nameError === "long"
                ? coinMessage(loc(), "nameLong")
                : undefined
          }
          label={coinMessage(loc(), "nameLabel")}
          onInput={props.onNameInput}
          value={props.name}
        />
        <SetupField
          disabled={props.busy}
          error={
            props.symbolError === "invalid"
              ? coinMessage(loc(), "symbolInvalid")
              : undefined
          }
          label={coinMessage(loc(), "symbolLabel")}
          onInput={(value) => props.onSymbolInput?.(value.toUpperCase())}
          value={props.symbol}
        />
        <div class="flex justify-end gap-3 pt-2">
          <Show when={props.onSkip}>
            {(skip) => (
              <Button
                onClick={skip()}
                size="lg"
                type="button"
                variant="outline"
              >
                {coinMessage(loc(), "skip")}
              </Button>
            )}
          </Show>
          <Button
            class="px-7"
            disabled={props.disabled}
            loading={props.busy}
            onClick={props.onContinue}
            size="lg"
            type="button"
          >
            {coinMessage(loc(), "continue")}
          </Button>
        </div>
      </div>
    </SetupShell>
  );
}

export const DAILY_REWARDS_ERRORS = {
  amount: "Check the amount.",
  perDay: "Check the coins a day.",
} as const;

export interface DailyRewardsPageProps {
  symbol: string;
  pictureSrc?: string;
  dollars: string;
  perDay: string;
  streakBonus: boolean;
  /** Headline in the estimate card, e.g. "50 million $HARBOR". */
  estimateCoins?: string;
  /** Subline in the estimate card, e.g. "Lasts 100 daily members about 6 months". */
  estimateDuration?: string;
  estimateLoading?: boolean;
  estimateError?: string;
  error?: keyof typeof DAILY_REWARDS_ERRORS;
  busy?: boolean;
  step?: RailStep | false;
  locale?: CoinLocale;
  onDollarsInput?: (value: string) => void;
  onPerDayInput?: (value: string) => void;
  onStreakBonusChange?: (checked: boolean) => void;
  onBack?: () => void;
  onSkip?: () => void;
  onContinue?: () => void;
}

export function DailyRewardsPage(props: DailyRewardsPageProps) {
  const id = createUniqueId();
  const dollarsId = `${id}-dollars`;
  const perDayId = `${id}-per-day`;
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  const shellStep = () => (props.step === false ? undefined : props.step ?? "coin");
  return (
    <SetupShell step={shellStep()}>
      <div
        class="flex flex-col gap-5 lg:gap-7"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          line={coinMessage(loc(), "dailyRewardsLine")}
          onBack={props.onBack}
          title={coinMessage(loc(), "dailyRewardsTitle")}
        />
        <div class="flex flex-col divide-y divide-border-soft rounded-2xl border border-border">
          <div class="flex min-h-16 items-center gap-3 px-4 py-3">
            <label
              class="min-w-0 flex-1 font-medium text-foreground"
              for={dollarsId}
            >
              {coinMessage(loc(), "youPutIn")}
            </label>
            <Input
              aria-invalid={props.error === "amount" ? "true" : undefined}
              autocomplete="off"
              class={cn(
                "h-10 w-28 px-3 py-0 text-end tabular-nums",
                props.error === "amount" && "border-destructive",
              )}
              dir="ltr"
              disabled={props.busy}
              id={dollarsId}
              inputmode="decimal"
              onInput={(event) =>
                props.onDollarsInput?.(event.currentTarget.value)
              }
              type="text"
              value={props.dollars}
            />
          </div>
          <div class="flex min-h-16 items-center gap-3 px-4 py-3">
            <div class="flex min-w-0 flex-1 flex-col">
              <label class="font-medium text-foreground" for={perDayId}>
                {coinMessage(loc(), "coinsADay")}
              </label>
              <span class="text-sm leading-5 text-muted-foreground">
                {coinMessage(loc(), "forEachMember")}
              </span>
            </div>
            <Input
              aria-invalid={props.error === "perDay" ? "true" : undefined}
              autocomplete="off"
              class={cn(
                "h-10 w-28 px-3 py-0 text-end tabular-nums",
                props.error === "perDay" && "border-destructive",
              )}
              dir="ltr"
              disabled={props.busy}
              id={perDayId}
              inputmode="numeric"
              onInput={(event) =>
                props.onPerDayInput?.(event.currentTarget.value)
              }
              type="text"
              value={props.perDay}
            />
          </div>
          <div class="flex min-h-16 items-center gap-3 px-4 py-3">
            <div class="flex min-w-0 flex-1 flex-col">
              <span class="font-medium text-foreground">
                {coinMessage(loc(), "streakBonus")}
              </span>
              <span class="text-sm leading-5 text-muted-foreground">
                {coinMessage(loc(), "upToDouble")}
              </span>
            </div>
            <Switch
              aria-label={coinMessage(loc(), "streakBonus")}
              checked={props.streakBonus}
              disabled={props.busy}
              onChange={(checked) => props.onStreakBonusChange?.(checked)}
            />
          </div>
        </div>

        <Show when={props.error}>
          {(error) => (
            <p class="text-sm leading-5 text-destructive-text" role="alert">
              {error() === "amount"
                ? coinMessage(loc(), "amountError")
                : coinMessage(loc(), "perDayError")}
            </p>
          )}
        </Show>

        <Show
          when={props.estimateLoading || props.estimateCoins || props.estimateError}
        >
          <div
            aria-busy={props.estimateLoading ? "true" : undefined}
            class="flex items-center gap-4 rounded-xl bg-card p-4"
            role="status"
          >
            <CoinPicture
              size="md"
              src={props.pictureSrc}
              symbol={props.symbol}
            />
            <div class="flex min-w-0 flex-1 flex-col">
              <Show
                when={!props.estimateLoading}
                fallback={
                  <>
                    <span class="sr-only">{coinMessage(loc(), "estimating")}</span>
                    <Skeleton class="h-6 w-40 rounded-md" />
                    <Skeleton class="mt-1.5 h-4 w-56 max-w-full rounded-md" />
                  </>
                }
              >
                <Show
                  when={props.estimateCoins}
                  fallback={
                    <span class="text-sm leading-5 text-muted-foreground">
                      {props.estimateError}
                    </span>
                  }
                >
                  {(coins) => (
                    <>
                      <span class="text-lg font-semibold leading-[26px] text-foreground">
                        {coins()}
                      </span>
                      <Show when={props.estimateDuration}>
                        {(duration) => (
                          <span class="text-sm leading-5 text-muted-foreground">
                            {duration()}
                          </span>
                        )}
                      </Show>
                    </>
                  )}
                </Show>
              </Show>
            </div>
          </div>
        </Show>

        <div class="flex justify-end gap-3 pt-2">
          <Show when={props.onSkip}>
            {(skip) => (
              <Button
                onClick={skip()}
                size="lg"
                type="button"
                variant="outline"
              >
                {coinMessage(loc(), "skip")}
              </Button>
            )}
          </Show>
          <Button
            class="px-7"
            loading={props.busy}
            onClick={props.onContinue}
            size="lg"
            type="button"
          >
            {coinMessage(loc(), "continue")}
          </Button>
        </div>
      </div>
    </SetupShell>
  );
}

export interface AddMoneyPageProps {
  /** Whole dollars still needed, e.g. 51 or 31. */
  missingDollars: number;
  /** Full wallet address. */
  address: string;
  /** Formatted current wallet balance, e.g. "$0.00" or "$20.00". */
  inWallet: string;
  /** Network name shown in the subtitle (defaults to "MegaETH" for stories; live
   * testnet passes "MegaETH testnet"). */
  networkLabel?: string;
  /** True when the wallet opens its own deposit page; false shows "Copy address". */
  canAddMoney?: boolean;
  addingMoney?: boolean;
  /** Step progress count, e.g. "5 of 5". */
  count?: string;
  step?: RailStep | false;
  /** Generated QR code data URL for `address`. Omit when unavailable; never
   * falls back to an example QR code. */
  qrSrc?: string;
  earlierApprovalNotice?: boolean;
  error?: string;
  locale?: CoinLocale;
  onBack?: () => void;
  onSkip?: () => void;
  onAddMoney?: () => void;
}

export function AddMoneyPage(props: AddMoneyPageProps) {
  const [showWholeAddress, setShowWholeAddress] = createSignal(false);
  createEffect(
    () => props.address,
    () => {
      setShowWholeAddress(false);
    },
  );
  const { status, copy } = createClipboardCopy(
    () => props.address,
    () => setShowWholeAddress(true),
  );
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  const shellStep = () =>
    props.step === false ? undefined : props.step ?? "approve";
  const count = () =>
    props.count ?? (props.step === false ? undefined : "5 of 5");
  const network = () => props.networkLabel ?? "MegaETH";
  return (
    <SetupShell step={shellStep()}>
      <div
        class="flex flex-col gap-5 lg:gap-7"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          count={count()}
          error={props.error}
          line={coinMessage(loc(), "addLine", { network: network() })}
          onBack={props.onBack}
          title={coinMessage(loc(), "addTitle", {
            dollars: props.missingDollars.toLocaleString("en-US"),
          })}
        />
        <Show when={props.earlierApprovalNotice}>
          <SetupAlert>{coinMessage(loc(), "earlierApprovalNotice")}</SetupAlert>
        </Show>
        <Show when={props.qrSrc}>
          {(src) => (
            <div class="self-center overflow-hidden rounded-xl bg-white">
              <img
                alt={coinMessage(loc(), "qrAlt")}
                class="block size-44"
                src={src()}
              />
            </div>
          )}
        </Show>
        <div class="flex flex-col divide-y divide-border-soft rounded-2xl border border-border">
          <div class="flex min-h-16 items-center gap-3 px-4 py-3">
            <span class="min-w-0 flex-1 font-medium text-foreground">
              {coinMessage(loc(), "yourAddress")}
            </span>
            <div class="flex min-w-0 items-center gap-1">
              <Show
                when={showWholeAddress()}
                fallback={
                  <span
                    class="text-base tabular-nums text-muted-foreground"
                    dir="ltr"
                    title={props.address}
                  >
                    <span aria-hidden="true">{shortAddress(props.address)}</span>
                    <span class="sr-only">{props.address}</span>
                  </span>
                }
              >
                <span
                  class="select-all font-mono text-sm text-muted-foreground wrap-anywhere"
                  dir="ltr"
                >
                  {props.address}
                </span>
              </Show>
              <CopyButton
                copiedAriaLabel={coinMessage(loc(), "copiedAddressAria")}
                copyAriaLabel={coinMessage(loc(), "copyAddressAria")}
                failedMessage={coinMessage(loc(), "copyAddressFailed")}
                label="address"
                onFailed={() => setShowWholeAddress(true)}
                value={props.address}
              />
            </div>
          </div>
          <div class="flex min-h-16 items-center gap-3 px-4 py-3">
            <span class="min-w-0 flex-1 font-medium text-foreground">
              {coinMessage(loc(), "inYourWallet")}
            </span>
            <span class="text-base tabular-nums text-muted-foreground" dir="ltr">
              {props.inWallet}
            </span>
          </div>
        </div>
        <div class="flex justify-end gap-3 pt-2">
          <Show when={props.onSkip}>
            {(skip) => (
              <Button onClick={skip()} size="lg" type="button" variant="outline">
                {coinMessage(loc(), "skip")}
              </Button>
            )}
          </Show>
          <Show
            when={props.canAddMoney !== false}
            fallback={
              <Button
                class="px-7"
                onClick={() => void copy()}
                size="lg"
                type="button"
              >
                {status() === "copied"
                  ? coinMessage(loc(), "copied")
                  : coinMessage(loc(), "copyAddress")}
              </Button>
            }
          >
            <Button
              class="px-7"
              loading={props.addingMoney}
              onClick={props.onAddMoney}
              size="lg"
              type="button"
            >
              {coinMessage(loc(), "addMoney")}
            </Button>
          </Show>
        </div>
      </div>
    </SetupShell>
  );
}

export const CREATE_COIN_ERRORS = {
  "not-approved": "Not approved.",
  "price-changed": "The price changed.",
  "not-ready": "This step isn’t ready yet. Nothing can be paid.",
  unavailable: "Couldn’t reach the coin service. Try again.",
  failed: "That didn’t work. Try again.",
} as const;

export type CreateCoinError = keyof typeof CREATE_COIN_ERRORS;

function createCoinErrorText(error: CreateCoinError, locale: CoinLocale): string {
  switch (error) {
    case "not-approved":
      return coinMessage(locale, "errorNotApproved");
    case "price-changed":
      return coinMessage(locale, "errorPriceChanged");
    case "not-ready":
      return coinMessage(locale, "errorNotReady");
    case "unavailable":
      return coinMessage(locale, "errorUnavailable");
    case "failed":
      return coinMessage(locale, "errorFailed");
  }
}

export interface CreateCoinApprovalPageProps {
  name: string;
  symbol: string;
  rewardsLabel: string;
  putInLabel: string;
  feeLabel: string;
  ownerAddress?: string;
  networkLabel?: string;
  count?: string;
  step?: RailStep | false;
  approving?: boolean;
  approveDisabled?: boolean;
  termsLoading?: boolean;
  termsUnknown?: boolean;
  browserUnsupported?: boolean;
  earlierApprovalNotice?: boolean;
  error?: CreateCoinError;
  locale?: CoinLocale;
  onBack?: () => void;
  onApprove?: () => void;
  onRetryTerms?: () => void;
}

export function CreateCoinApprovalPage(props: CreateCoinApprovalPageProps) {
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  const shellStep = () =>
    props.step === false ? undefined : props.step ?? "approve";
  const count = () =>
    props.count ?? (props.step === false ? undefined : "5 of 5");
  const rows = () => {
    const items: Array<{ label: string; value: string; detail?: string }> = [
      {
        label: coinMessage(loc(), "rowCoin"),
        value: formatCoinLabel(props.name, props.symbol, loc()),
      },
      { label: coinMessage(loc(), "rowRewards"), value: props.rewardsLabel },
      { label: coinMessage(loc(), "rowYouPutIn"), value: props.putInLabel },
      { label: coinMessage(loc(), "rowFee"), value: props.feeLabel },
    ];
    if (props.ownerAddress) {
      items.push({
        label: coinMessage(loc(), "rowWallet"),
        value: shortAddress(props.ownerAddress),
        detail: props.ownerAddress,
      });
    }
    if (props.networkLabel) {
      items.push({
        label: coinMessage(loc(), "rowNetwork"),
        value: props.networkLabel,
      });
    }
    return items;
  };
  const headingError = () => {
    if (props.browserUnsupported) return coinMessage(loc(), "browserLockRequired");
    if (props.error) return createCoinErrorText(props.error, loc());
    if (props.termsUnknown) return coinMessage(loc(), "termsFailed");
    return undefined;
  };
  return (
    <SetupShell step={shellStep()}>
      <div
        class="flex flex-col gap-5 lg:gap-7"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          count={count()}
          error={headingError()}
          line={coinMessage(loc(), "createCoinLine")}
          onBack={props.onBack}
          title={coinMessage(loc(), "createCoinTitle")}
        />
        <Show when={props.earlierApprovalNotice && !props.browserUnsupported}>
          <SetupAlert>{coinMessage(loc(), "earlierApprovalNotice")}</SetupAlert>
        </Show>
        <ApprovalSummary compact rows={rows()} />
        <Show when={!props.browserUnsupported}>
          <Show
            when={!props.termsUnknown && !props.termsLoading}
            fallback={
              <Show
                when={props.termsUnknown && props.onRetryTerms}
                fallback={
                  <SetupAction
                    disabled
                    label={coinMessage(loc(), "oneMoment")}
                    loading={props.termsLoading}
                  />
                }
              >
                {(retry) => (
                  <SetupAction
                    label={coinMessage(loc(), "tryAgain")}
                    loading={props.termsLoading}
                    onClick={retry()}
                  />
                )}
              </Show>
            }
          >
            <SetupAction
              disabled={props.approveDisabled}
              label={
                props.approving
                  ? coinMessage(loc(), "oneMoment")
                  : coinMessage(loc(), "approve")
              }
              loading={props.approving}
              onClick={props.onApprove}
            />
          </Show>
        </Show>
      </div>
    </SetupShell>
  );
}

export interface CoinLivePageProps {
  symbol: string;
  coinsLabel: string;
  pictureSrc?: string;
  locale?: CoinLocale;
  onDone?: () => void;
}

/** Not drawn in Paper; follows the finished page of setup (`StatusPage kind="live"`). */
export function CoinLivePage(props: CoinLivePageProps) {
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  return (
    <SetupShell>
      <section
        class="flex flex-col items-center gap-5"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
        role="status"
      >
        <CoinPicture size="lg" src={props.pictureSrc} symbol={props.symbol} />
        <StateText
          line={coinMessage(loc(), "coinLiveLine", { coins: props.coinsLabel })}
          title={coinMessage(loc(), "coinLiveTitle", { symbol: props.symbol })}
        />
        <div class="flex justify-center pt-2">
          <Button class="px-7" onClick={props.onDone} size="lg" type="button">
            {coinMessage(loc(), "done")}
          </Button>
        </div>
      </section>
    </SetupShell>
  );
}

export interface CoinCheckingPageProps {
  mode: "checking" | "confirming";
  error?: string;
  locale?: CoinLocale;
  onRetry?: () => void;
  onBack?: () => void;
  onSkip?: () => void;
}

/** Centered wait or recoverable failure while checking the chain before asking
 * for money or approval. Never holds up setup when the coin service fails. */
export function CoinCheckingPage(props: CoinCheckingPageProps) {
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  return (
    <SetupShell>
      <div
        class="flex flex-col gap-5"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <Show
          when={props.error}
          fallback={
            <section
              aria-busy="true"
              aria-live="polite"
              class="flex flex-col items-center gap-5 py-4"
            >
              <Spinner class="size-14 text-primary" />
              <StateText
                title={
                  props.mode === "confirming"
                    ? coinMessage(loc(), "confirmingCoin")
                    : coinMessage(loc(), "checkingCoin")
                }
              />
              <Show when={props.onSkip}>
                {(skip) => (
                  <Button
                    onClick={skip()}
                    size="lg"
                    type="button"
                    variant="outline"
                  >
                    {coinMessage(loc(), "skip")}
                  </Button>
                )}
              </Show>
            </section>
          }
        >
          {(err) => (
            <>
              <SetupHeading
                error={err()}
                onBack={props.onBack}
                title={coinMessage(loc(), "yourCoinTitle")}
              />
              <div class="flex flex-wrap justify-end gap-3 pt-2">
                <Show when={props.onSkip}>
                  {(skip) => (
                    <Button
                      onClick={skip()}
                      size="lg"
                      type="button"
                      variant="outline"
                    >
                      {coinMessage(loc(), "skip")}
                    </Button>
                  )}
                </Show>
                <Show when={props.onRetry}>
                  {(retry) => (
                    <Button
                      class="px-7"
                      onClick={retry()}
                      size="lg"
                      type="button"
                    >
                      {coinMessage(loc(), "tryAgain")}
                    </Button>
                  )}
                </Show>
              </div>
            </>
          )}
        </Show>
      </div>
    </SetupShell>
  );
}

export interface CoinUnconfirmedPageProps {
  checking?: boolean;
  code?: string;
  notYetConfirmed?: boolean;
  locale?: CoinLocale;
  onCheckAgain?: () => void;
  onLeave?: () => void;
  leaveLabel?: string;
}

/** Read-only state for an unresolved launch attempt (lost answer, timeout,
 * transient service outage, launch_time_missing, reload, or second window).
 * Never offers Approve or lets the owner edit the coin while status is unknown. */
export function CoinUnconfirmedPage(props: CoinUnconfirmedPageProps) {
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  return (
    <SetupShell>
      <div
        class="flex flex-col gap-5"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          line={coinMessage(loc(), "unconfirmedLine")}
          title={coinMessage(loc(), "unconfirmedTitle")}
        />
        <Show when={props.code}>
          {(code) => (
            <SetupErrorCode
              code={code()}
              label={coinMessage(loc(), "errorCodeLabel")}
            />
          )}
        </Show>
        <Show when={props.notYetConfirmed && !props.code}>
          <p class="text-sm leading-5 text-muted-foreground" role="status">
            {coinMessage(loc(), "unconfirmedNotYet")}
          </p>
        </Show>
        <div class="flex flex-wrap justify-end gap-3 pt-2">
          <Show when={props.onLeave}>
            {(leave) => (
              <Button
                onClick={leave()}
                size="lg"
                type="button"
                variant="outline"
              >
                {props.leaveLabel ?? coinMessage(loc(), "skip")}
              </Button>
            )}
          </Show>
          <Button
            class="px-7"
            disabled={props.checking}
            loading={props.checking}
            onClick={props.onCheckAgain}
            size="lg"
            type="button"
          >
            {coinMessage(loc(), "checkAgain")}
          </Button>
        </div>
      </div>
    </SetupShell>
  );
}

export interface CoinSettingsPageProps {
  name: string;
  symbol: string;
  pictureSrc?: string;
  networkLabel: string;
  ownerAddress: string;
  signerAddress?: string | null;
  stockHeadline?: string | null;
  stockDuration?: string | null;
  stockLoading?: boolean;
  deliveryPaused?: boolean;
  deliveryHeld?: boolean;
  deliveryHoldReason?: Web2CoinHoldReason | null;
  copyNeededAfterLaunch?: boolean;
  lastDelivery?: CoinDeliverySummary | null;
  onChainPaused?: boolean | null;
  feeAccountEmpty?: boolean | null;
  signerMatchesOnChain?: boolean | null;
  perDay: string;
  streakBonus: boolean;
  rulesError?: string;
  rulesSaved?: boolean;
  savingRules?: boolean;
  upkeepBusy?: boolean;
  reconciling?: boolean;
  reconcileResult?: CoinReconcileResult | null;
  upkeepError?: { message: string; code?: string };
  locale?: CoinLocale;
  onPerDayInput?: (value: string) => void;
  onStreakBonusChange?: (checked: boolean) => void;
  onSaveRules?: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onReconcile?: () => void;
  onBack?: () => void;
}

/** Settings detail page for a live coin: status, post-launch copy prompt,
 * delivery hold/pause/reconcile upkeep controls, fee account notice, and daily
 * rewards rule updates (effective tomorrow). */
export function CoinSettingsPage(props: CoinSettingsPageProps) {
  const id = createUniqueId();
  const perDayId = `${id}-per-day`;
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  const deliveryStatus = () => {
    if (props.signerMatchesOnChain === false) {
      return coinMessage(loc(), "settingsSignerMismatch");
    }
    if (props.feeAccountEmpty) {
      return coinMessage(loc(), "settingsFeeAccountEmpty");
    }
    if (props.deliveryPaused || props.onChainPaused) {
      return coinMessage(loc(), "settingsDeliveryPaused");
    }
    if (props.deliveryHeld) {
      if (props.deliveryHoldReason === "restore") {
        return coinUpkeepMessage(loc(), "statusHeldRestore");
      }
      if (props.deliveryHoldReason === "return") {
        return coinUpkeepMessage(loc(), "statusHeldReturn");
      }
      return coinUpkeepMessage(loc(), "statusHeldUpgrade");
    }
    return coinMessage(loc(), "settingsDeliveryActive");
  };
  const lastRunText = () => {
    const last = props.lastDelivery;
    if (!last) return coinUpkeepMessage(loc(), "lastRunNone");
    return coinUpkeepMessage(loc(), "lastRunDetail", {
      time: backupCopyTime(last.at * 1000),
      waiting: String(last.waitingCount),
      failed: String(last.failedCount),
    });
  };
  const chainSummary = () => {
    const result = props.reconcileResult;
    if (!result) return undefined;
    return formatCoinChainSummary(result, loc());
  };
  const upkeepDisabled = () => Boolean(props.upkeepBusy || props.reconciling);
  const hasUpkeepControls = () =>
    Boolean(props.onPause || props.onResume || props.onReconcile);
  const stockText = () => {
    if (props.stockLoading) return "…";
    if (!props.stockHeadline) return coinMessage(loc(), "settingsStockUnavailable");
    return props.stockDuration
      ? `${props.stockHeadline} · ${props.stockDuration}`
      : props.stockHeadline;
  };
  return (
    <SetupShell>
      <div
        class="flex flex-col gap-5"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          error={props.upkeepError?.message}
          onBack={props.onBack}
          title={coinMessage(loc(), "settingsLiveTitle")}
        />
        <Show when={props.copyNeededAfterLaunch}>
          <SetupAlert>
            {coinUpkeepMessage(loc(), "copyNeededAlert", {
              symbol: `$${props.symbol}`,
            })}
          </SetupAlert>
        </Show>
        <Show when={props.upkeepError?.code}>
          {(code) => (
            <SetupErrorCode
              code={code()}
              label={coinMessage(loc(), "errorCodeLabel")}
            />
          )}
        </Show>
        <div class="setup-rows flex flex-col gap-5">
          <div class="flex items-center gap-4">
            <CoinPicture
              size="md"
              src={props.pictureSrc}
              symbol={props.symbol}
            />
            <div class="flex min-w-0 flex-1 flex-col items-start">
              <span class="max-w-full truncate font-semibold text-foreground">
                {props.name}
              </span>
              <span class="w-fit text-sm text-muted-foreground" dir="ltr">
                ${props.symbol}
              </span>
            </div>
          </div>

          <SettingsFacts label={coinMessage(loc(), "settingsLiveTitle")}>
            <SettingsFact
              label={coinMessage(loc(), "settingsNetwork")}
              value={props.networkLabel}
            />
            <SettingsFact
              label={coinMessage(loc(), "settingsStock")}
              value={stockText()}
            />
            <SettingsFact
              label={coinMessage(loc(), "settingsDelivery")}
              value={deliveryStatus()}
            />
            <Show when={props.lastDelivery !== undefined}>
              <SettingsFact
                label={coinUpkeepMessage(loc(), "factLastRun")}
                value={lastRunText()}
              />
            </Show>
            <Show when={chainSummary()}>
              {(text) => (
                <SettingsFact
                  label={coinUpkeepMessage(loc(), "factChain")}
                  value={text()}
                />
              )}
            </Show>
            <AddressFact
              address={props.ownerAddress}
              copiedAriaLabel={coinMessage(loc(), "copiedAddressAria")}
              copyAriaLabel={coinMessage(loc(), "copyAddressAria")}
              copyFailedMessage={coinMessage(loc(), "copyAddressFailed")}
              label={coinMessage(loc(), "settingsOwnerWallet")}
            />
          </SettingsFacts>

          <Show when={props.feeAccountEmpty && props.signerAddress}>
            {(signer) => (
              <div class="flex flex-col gap-2 rounded-xl border border-warning/40 bg-card p-4">
                <p class="text-sm text-warning" role="status">
                  {coinMessage(loc(), "settingsFeeAccountNote")}
                </p>
                <SettingsFacts
                  label={coinMessage(loc(), "settingsFeeAccountAddress")}
                >
                  <AddressFact
                    address={signer()}
                    copiedAriaLabel={coinMessage(loc(), "copiedAddressAria")}
                    copyAriaLabel={coinMessage(loc(), "copyAddressAria")}
                    copyFailedMessage={coinMessage(loc(), "copyAddressFailed")}
                    label={coinMessage(loc(), "addressLabel")}
                  />
                </SettingsFacts>
              </div>
            )}
          </Show>

          <section
            aria-label={coinMessage(loc(), "settingsRulesTitle")}
            class="flex flex-col gap-3"
          >
            <h2 class="text-sm font-medium text-muted-foreground">
              {coinMessage(loc(), "settingsRulesTitle")}
            </h2>
            <div class="flex flex-col divide-y divide-border-soft rounded-2xl border border-border">
              <div class="flex min-h-16 items-center gap-3 px-4 py-3">
                <div class="flex min-w-0 flex-1 flex-col">
                  <label class="font-medium text-foreground" for={perDayId}>
                    {coinMessage(loc(), "coinsADay")}
                  </label>
                  <span class="text-sm leading-5 text-muted-foreground">
                    {coinMessage(loc(), "forEachMember")}
                  </span>
                </div>
                <Input
                  aria-invalid={props.rulesError ? "true" : undefined}
                  autocomplete="off"
                  class={cn(
                    "h-10 w-28 px-3 py-0 text-end tabular-nums",
                    props.rulesError && "border-destructive",
                  )}
                  dir="ltr"
                  disabled={props.savingRules}
                  id={perDayId}
                  inputmode="numeric"
                  onInput={(event) =>
                    props.onPerDayInput?.(event.currentTarget.value)
                  }
                  type="text"
                  value={props.perDay}
                />
              </div>
              <div class="flex min-h-16 items-center gap-3 px-4 py-3">
                <div class="flex min-w-0 flex-1 flex-col">
                  <span class="font-medium text-foreground">
                    {coinMessage(loc(), "streakBonus")}
                  </span>
                  <span class="text-sm leading-5 text-muted-foreground">
                    {coinMessage(loc(), "upToDouble")}
                  </span>
                </div>
                <Switch
                  aria-label={coinMessage(loc(), "streakBonus")}
                  checked={props.streakBonus}
                  disabled={props.savingRules}
                  onChange={(checked) => props.onStreakBonusChange?.(checked)}
                />
              </div>
            </div>
            <Show when={props.rulesError}>
              {(err) => (
                <p class="text-sm leading-5 text-destructive-text" role="alert">
                  {err()}
                </p>
              )}
            </Show>
            <Show when={props.rulesSaved && !props.rulesError}>
              <p class="text-sm leading-5 text-muted-foreground" role="status">
                {coinMessage(loc(), "settingsRulesSaved")}
              </p>
            </Show>
            <div class="flex justify-end">
              <Button
                class="px-7"
                loading={props.savingRules}
                onClick={props.onSaveRules}
                size="lg"
                type="button"
              >
                {coinMessage(loc(), "settingsRulesSave")}
              </Button>
            </div>
          </section>

          <Show when={hasUpkeepControls()}>
            <div class="flex flex-col gap-3">
              <Show
                when={
                  !props.deliveryPaused && (props.onPause || props.onResume)
                }
              >
                <p class="text-sm leading-5 text-muted-foreground">
                  {coinUpkeepMessage(loc(), "pauseScopeNote")}
                </p>
              </Show>
              <div class="flex flex-wrap justify-end gap-3 pt-1">
                <Show when={props.onReconcile}>
                  <Button
                    class="px-5"
                    disabled={upkeepDisabled()}
                    loading={props.reconciling}
                    onClick={props.onReconcile}
                    size="lg"
                    type="button"
                    variant="outline"
                  >
                    {coinUpkeepMessage(loc(), "checkChainButton")}
                  </Button>
                </Show>
                <Show when={props.onPause || props.onResume}>
                  <Show
                    when={props.deliveryPaused}
                    fallback={
                      <Button
                        class="px-6"
                        disabled={upkeepDisabled()}
                        loading={props.upkeepBusy}
                        onClick={props.onPause}
                        size="lg"
                        type="button"
                        variant="outline"
                      >
                        {props.upkeepBusy
                          ? coinUpkeepMessage(loc(), "oneMoment")
                          : coinUpkeepMessage(loc(), "pauseButton")}
                      </Button>
                    }
                  >
                    <Button
                      class="px-6"
                      disabled={upkeepDisabled()}
                      loading={props.upkeepBusy}
                      onClick={props.onResume}
                      size="lg"
                      type="button"
                    >
                      {props.upkeepBusy
                        ? coinUpkeepMessage(loc(), "oneMoment")
                        : coinUpkeepMessage(loc(), "resumeButton")}
                    </Button>
                  </Show>
                </Show>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </SetupShell>
  );
}

export interface CoinUnavailablePageProps {
  code?: string;
  locale?: CoinLocale;
  onBack?: () => void;
}

/** Settings detail page when the host coin service failed to open on startup. */
export function CoinUnavailablePage(props: CoinUnavailablePageProps) {
  const loc = () => resolveLocale(props.locale);
  const ar = () => loc() === "ar";
  return (
    <SetupShell>
      <div
        class="flex flex-col gap-5"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          line={coinMessage(loc(), "settingsUnavailableLine")}
          onBack={props.onBack}
          title={coinMessage(loc(), "settingsUnavailableTitle")}
        />
        <div class="flex items-center gap-3 rounded-xl border border-border bg-card p-4">
          <IconWarningCircle
            aria-hidden="true"
            class="size-6 shrink-0 text-warning"
          />
          <Show
            when={props.code}
            fallback={
              <span class="text-sm text-muted-foreground">
                {coinMessage(loc(), "settingsUnavailableLine")}
              </span>
            }
          >
            {(code) => (
              <SetupErrorCode
                code={code()}
                label={coinMessage(loc(), "errorCodeLabel")}
              />
            )}
          </Show>
        </div>
      </div>
    </SetupShell>
  );
}
