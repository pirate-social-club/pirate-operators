// Community coin Send and Swap sheets.
// Reference: Paper board a2E8K (Flows/Rewards/Coin), 2BN-0 (Flows/Wallet/Send),
// and Flows/Rewards/Coin send states.
import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconCaretDown,
  IconCheckCircle,
  Modal,
  ModalContent,
  ModalHeader,
  ModalTitle,
  TextField,
  TextFieldInput,
  TextFieldLabel,
  Type,
  cn,
} from "../../design-system.ts";
import { liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import type { LocaleCode } from "../../locale.ts";
import { formatWholeCoins } from "../../ui/coin-format.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import {
  checkCoinRecipient,
  parseWholeCoinSendAmount,
} from "../coin-send-model.ts";
import { coinWalletMessage, type CoinWalletKey } from "./coin-wallet-locale.ts";
import { CoinTokenIcon, type CoinTokenKind } from "./coin-wallet-view.tsx";

export interface CoinSendTokenOption {
  readonly id: string;
  readonly kind: CoinTokenKind;
  readonly symbol: string;
  readonly name: string;
  readonly available: number;
  readonly availableLabel: string;
  readonly iconSrc?: string | null;
}

export type CoinSendSheetStep =
  | "loading"
  | "earlier"
  | "details"
  | "review"
  | "checking"
  | "sent"
  | "not-sent"
  | "unclear";

export interface CoinSendEarlierProps {
  readonly amount: number;
  readonly to: string;
  readonly timeLabel: string;
  readonly original?: OriginalSend;
}

interface OriginalSend {
  readonly reported?: string;
  readonly what: string;
  readonly amount: number;
  readonly to: string;
}

export interface CoinSendSettledProps {
  readonly amount: number;
  readonly to: string;
}

export interface CoinSendUnclearProps {
  readonly original?: OriginalSend;
  readonly txHash: string | null;
  readonly blockNumber?: string;
}

export interface CoinSendSheetProps {
  readonly tokens: readonly CoinSendTokenOption[];
  readonly initialTokenId?: string;
  readonly initialTo?: string;
  readonly initialAmount?: string;
  readonly initialStep?: CoinSendSheetStep;
  /** Controlled live step; omit in uncontrolled Storybook previews. */
  readonly step?: CoinSendSheetStep;
  readonly to?: string;
  readonly onToChange?: (value: string) => void;
  readonly amount?: string;
  readonly onAmountChange?: (value: string) => void;
  readonly earlier?: CoinSendEarlierProps | null;
  readonly settled?: CoinSendSettledProps | null;
  readonly unclear?: CoinSendUnclearProps | null;
  readonly notSentOriginal?: OriginalSend;
  readonly notSentAmount?: number;
  readonly notSentMessage?: string;
  readonly checkingSlow?: boolean;
  readonly notice?: string;
  readonly submitting?: boolean;
  /** Daily transfer cap or wallet-ready amount for the community coin; when below available, shown under Amount. */
  readonly readyToday?: number;
  readonly readyReason?: "ok" | "daily_cap" | "empty" | "paused";
  readonly refusedRecipients?: readonly (string | null | undefined)[];
  readonly senderAddress?: string;
  readonly forceMobile?: boolean;
  readonly locale?: LocaleCode;
  readonly onClose?: () => void;
  readonly onNext?: () => void;
  readonly onBackToDetails?: () => void;
  readonly onSubmitReview?: () => void;
  readonly onEarlierNewSend?: () => void;
  readonly onSentDone?: () => void;
  readonly onSentNewSend?: () => void;
  readonly onTryAgain?: () => void;
  readonly onUnclearDone?: () => void;
  readonly onUnclearNewSend?: () => void;
}

function parseNumericAmount(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!cleaned) return 0;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : 0;
}

function shortAddress(address: string): string {
  return address.length <= 14
    ? address
    : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function CoinSendSheet(props: CoinSendSheetProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);

  const [selectedId, setSelectedId] = createSignal(
    props.initialTokenId ?? props.tokens[0]?.id ?? "coin",
  );
  const [localTo, setLocalTo] = createSignal(props.initialTo ?? "");
  const [localAmount, setLocalAmount] = createSignal(props.initialAmount ?? "");
  const [localStep, setLocalStep] = createSignal<CoinSendSheetStep>(
    props.initialStep ?? "details",
  );

  const controlled = () => props.step !== undefined;
  const step = () => props.step ?? localStep();
  const to = () => (props.to !== undefined ? props.to : localTo());
  const setTo = (value: string) => {
    if (props.onToChange) props.onToChange(value);
    else setLocalTo(value);
  };
  const amount = () => (props.amount !== undefined ? props.amount : localAmount());
  const setAmount = (value: string) => {
    if (props.onAmountChange) props.onAmountChange(value);
    else setLocalAmount(value);
  };

  const selectedToken = createMemo(
    () => props.tokens.find((token) => token.id === selectedId()) ?? props.tokens[0]!,
  );
  const originalSend = (original: OriginalSend) => (
    <p class="text-center text-sm text-muted-foreground">
      {t(original.reported === "replaced" ? "replacedSend" : "sendReference", {
        amount: formatWholeCoins(original.amount),
        symbol: selectedToken().symbol,
        to: shortAddress(original.to),
        reference: original.what.slice(-12),
      })}
    </p>
  );
  const typedAmount = () =>
    controlled() && selectedToken().kind === "coin"
      ? parseWholeCoinSendAmount(amount())
      : parseNumericAmount(amount());
  const hasDailyLimit = () =>
    selectedToken().kind === "coin" &&
    props.readyToday !== undefined &&
    props.readyToday < selectedToken().available;
  const maxMovable = () =>
    hasDailyLimit()
      ? Math.min(selectedToken().available, props.readyToday!)
      : selectedToken().available;
  const overDailyLimit = () => hasDailyLimit() && typedAmount() > maxMovable();
  const overAvailable = () =>
    controlled() && typedAmount() > selectedToken().available;
  const sender = () =>
    props.senderAddress ?? "0xfa170000000000000000000000000000000014b1";
  const recipientCheck = () =>
    checkCoinRecipient(to(), sender(), props.refusedRecipients);
  const recipientError = () => {
    if (!controlled()) return "";
    const result = recipientCheck();
    if (result.ok || result.reason === "empty") return "";
    if (result.reason === "checksum") return t("checkAddress");
    if (result.reason === "refused") return t("recipientNotAllowed");
    return t("invalidRecipient");
  };
  const recipientInvalid = () => recipientError().length > 0;
  const nextDisabled = () => {
    if (overDailyLimit()) return true;
    if (!controlled()) return false;
    return (
      !recipientCheck().ok ||
      typedAmount() < 1 ||
      overAvailable()
    );
  };
  const displayAmount = () =>
    amount().trim() ||
    (selectedToken().kind === "coin"
      ? formatWholeCoins(maxMovable())
      : selectedToken().availableLabel);
  const displayRecipient = () =>
    to().trim() || "0x7a3f00000000000000000000000000000000c21d";

  const fillMax = () => {
    const token = selectedToken();
    setAmount(
      token.kind === "coin"
        ? formatWholeCoins(maxMovable())
        : token.availableLabel,
    );
  };

  const isStatusScreen = () =>
    step() === "loading" ||
    step() === "earlier" ||
    step() === "checking" ||
    step() === "sent" ||
    step() === "not-sent" ||
    step() === "unclear";

  return (
    <Modal
      forceMobile={props.forceMobile}
      onOpenChange={(open) => {
        if (!open) props.onClose?.();
      }}
      open
    >
      <ModalContent
        class={cn(
          "flex max-h-[88dvh] w-full flex-col gap-4 overflow-y-auto px-5 pb-6 pt-3 focus:outline-none md:max-w-[480px] md:p-6",
          isStatusScreen() && "min-h-[340px] justify-center",
        )}
        dir={attrs().dir}
        hideCloseButtonOnMobile
        mobileSide="bottom"
      >
        <div class="flex flex-col gap-4" dir={attrs().dir} lang={attrs().lang}>
          <div
            aria-hidden="true"
            class="mx-auto h-1.5 w-12 shrink-0 rounded-full bg-border md:hidden"
          />
          <ModalHeader class="text-start">
            <ModalTitle class={step() === "details" ? undefined : "sr-only"}>
              {t("send")}
            </ModalTitle>
            <Show when={step() === "review"}>
              <Type as="h2" variant="h3">
                {t("review")}
              </Type>
            </Show>
          </ModalHeader>

          <Switch>
            <Match when={step() === "loading"}>
              <div class="flex flex-col gap-4 py-6" role="status">
                <ErrorState
                  centered
                  headingLevel="h2"
                  title={t("checkingSend")}
                  tone="waiting"
                />
              </div>
            </Match>

            <Match when={step() === "earlier" && props.earlier}>
              {(prev) => (
                <div class="flex flex-col gap-5 py-2" data-coin-send-state="earlier">
                  <ErrorState
                    centered
                    description={t("sentEarlierLine", {
                      amount: formatWholeCoins(prev().amount),
                      symbol: selectedToken().symbol,
                      to: shortAddress(prev().to),
                      time: prev().timeLabel,
                    })}
                    headingLevel="h2"
                    title={t("sentEarlier")}
                    tone="done"
                  />
                  <Show when={prev().original} keyed>{originalSend}</Show>
                  <div class="flex flex-col gap-3">
                    <Button
                      class="w-full"
                      onClick={() => props.onEarlierNewSend?.()}
                      size="lg"
                    >
                      {t("newSend")}
                    </Button>
                    <Button
                      class="w-full"
                      onClick={() => props.onClose?.()}
                      size="lg"
                      variant="outline"
                    >
                      {t("close")}
                    </Button>
                  </div>
                </div>
              )}
            </Match>

            <Match when={step() === "details"}>
              <div class="flex flex-col gap-4" data-coin-send-state="details">
                <Show
                  when={props.tokens.length > 1}
                  fallback={
                    <div class="flex h-[52px] w-full items-center gap-3 rounded-lg border border-input bg-background px-4 text-start">
                      <CoinTokenIcon
                        fallbackSymbol={selectedToken().symbol}
                        kind={selectedToken().kind}
                        size="sm"
                        src={selectedToken().iconSrc}
                      />
                      <span class="min-w-0 flex-1 font-semibold text-foreground">
                        {selectedToken().symbol}
                      </span>
                    </div>
                  }
                >
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      class="flex h-[52px] w-full items-center gap-3 rounded-lg border border-input bg-background px-4 text-start transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <CoinTokenIcon
                        fallbackSymbol={selectedToken().symbol}
                        kind={selectedToken().kind}
                        size="sm"
                        src={selectedToken().iconSrc}
                      />
                      <span class="min-w-0 flex-1 font-semibold text-foreground">
                        {selectedToken().symbol}
                        <span class="sr-only">, {t("chooseToken")}</span>
                      </span>
                      <IconCaretDown
                        aria-hidden="true"
                        class="size-[18px] shrink-0 text-muted-foreground"
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent class="w-64">
                      <div dir={attrs().dir} lang={attrs().lang} role="none">
                        <For each={props.tokens}>
                          {(token) => (
                            <DropdownMenuItem
                              class="flex items-center gap-3"
                              onSelect={() => {
                                setSelectedId(token.id);
                              }}
                            >
                              <CoinTokenIcon
                                fallbackSymbol={token.symbol}
                                kind={token.kind}
                                size="xs"
                                src={token.iconSrc}
                              />
                              <span class="min-w-0 flex-1 font-medium text-foreground">
                                {token.symbol}
                              </span>
                              <span class="text-sm tabular-nums text-muted-foreground" dir="ltr">
                                {token.availableLabel}
                              </span>
                            </DropdownMenuItem>
                          )}
                        </For>
                      </div>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </Show>

                <TextField
                  onChange={setTo}
                  validationState={recipientInvalid() ? "invalid" : "valid"}
                  value={to()}
                >
                  <TextFieldLabel>{t("to")}</TextFieldLabel>
                  <TextFieldInput
                    autocomplete="off"
                    placeholder="0x..."
                    spellcheck={false}
                  />
                </TextField>

                <Show when={recipientInvalid()}>
                  <p class="-mt-2 text-sm leading-5 text-destructive-text" role="alert">
                    {recipientError()}
                  </p>
                </Show>

                <TextField
                  onChange={setAmount}
                  validationState={
                    overDailyLimit() || overAvailable() ? "invalid" : "valid"
                  }
                  value={amount()}
                >
                  <div class="flex items-baseline justify-between gap-3">
                    <TextFieldLabel>{t("amount")}</TextFieldLabel>
                    <span class="text-sm tabular-nums text-muted-foreground">
                      {t("available", { amount: selectedToken().availableLabel })}
                    </span>
                  </div>
                  <div
                    class={cn(
                      "flex h-11 w-full items-center gap-2 rounded-[var(--radius-lg)] border border-input bg-background ps-4 pe-2 shadow-sm transition-[color,box-shadow,border-color] focus-within:border-border focus-within:ring-1 focus-within:ring-border-soft",
                      (overDailyLimit() || overAvailable()) &&
                        "border-destructive focus-within:border-destructive",
                    )}
                  >
                    <TextFieldInput
                      autocomplete="off"
                      class={cn(
                        "h-full min-w-0 flex-1 tabular-nums",
                        attrs().dir === "rtl" && "text-right",
                      )}
                      inputmode={
                        selectedToken().kind === "coin" ? "numeric" : "decimal"
                      }
                      variant="flat"
                    />
                    <span class="shrink-0 text-sm text-muted-foreground">
                      {selectedToken().symbol}
                    </span>
                    <button
                      class="shrink-0 rounded-md bg-secondary px-2.5 py-1 text-sm font-medium text-foreground hover:bg-secondary/80 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={maxMovable() < 1}
                      onClick={fillMax}
                      type="button"
                    >
                      {t("max")}
                    </button>
                  </div>
                </TextField>

                <Show when={hasDailyLimit() && !props.notice}>
                  <p
                    aria-live="polite"
                    class={cn(
                      "-mt-2 text-sm leading-5",
                      overDailyLimit()
                        ? "text-destructive-text"
                        : "text-muted-foreground",
                    )}
                    role={overDailyLimit() ? "alert" : undefined}
                  >
                    {props.readyReason === "paused"
                      ? t("readyPaused", {
                          amount: formatWholeCoins(props.readyToday!),
                        })
                      : props.readyReason === "empty"
                        ? t("readyEmpty", {
                            amount: formatWholeCoins(props.readyToday!),
                          })
                        : props.readyReason === "daily_cap" || !controlled()
                          ? t("readyToday", { amount: formatWholeCoins(props.readyToday!) })
                          : t("sendNotReady")}
                  </p>
                </Show>

                <Show when={props.notice}>
                  {(text) => (
                    <p class="-mt-1 text-sm leading-5 text-destructive-text" role="alert">
                      {text()}
                    </p>
                  )}
                </Show>

                <Button
                  class="w-full"
                  disabled={nextDisabled()}
                  onClick={() => {
                    if (props.onNext) props.onNext();
                    else setLocalStep("review");
                  }}
                  size="lg"
                >
                  {t("next")}
                </Button>
              </div>
            </Match>

            <Match when={step() === "review"}>
              <div class="flex flex-col gap-4" data-coin-send-state="review">
                <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                  <dt class="text-muted-foreground">{t("amount")}</dt>
                  <dd class="text-start tabular-nums text-foreground">
                    <span dir="ltr">
                      {controlled()
                        ? `${formatWholeCoins(typedAmount())} $${selectedToken().symbol}`
                        : `${displayAmount()} ${selectedToken().symbol}`}
                    </span>
                  </dd>
                  <dt class="text-muted-foreground">{t("from")}</dt>
                  <dd class="text-start tabular-nums text-foreground">
                    <span dir="ltr">{shortAddress(sender())}</span>
                  </dd>
                  <dt class="text-muted-foreground">{t("to")}</dt>
                  <dd class="break-all text-start tabular-nums text-foreground">
                    <span dir="ltr">{displayRecipient()}</span>
                  </dd>
                  <dt class="text-muted-foreground">{t("network")}</dt>
                  <dd class="text-start text-foreground">MegaETH</dd>
                  <dt class="text-muted-foreground">{t("fee")}</dt>
                  <dd class="text-start text-foreground">{t("feeUnderCent")}</dd>
                </dl>
                <Show when={props.notice}>
                  {(text) => (
                    <p class="text-sm leading-5 text-destructive-text" role="alert">
                      {text()}
                    </p>
                  )}
                </Show>
                <Button
                  class="w-full"
                  disabled={props.submitting}
                  loading={props.submitting}
                  onClick={() => {
                    if (props.onSubmitReview) props.onSubmitReview();
                    else setLocalStep("sent");
                  }}
                  size="lg"
                >
                  {controlled()
                    ? t("sendCoinAmount", {
                        amount: formatWholeCoins(typedAmount()),
                        symbol: selectedToken().symbol,
                      })
                    : t("sendAmount", {
                        amount: displayAmount(),
                        symbol: selectedToken().symbol,
                      })}
                </Button>
                <Button
                  class="w-full"
                  disabled={props.submitting}
                  onClick={() => {
                    if (props.onBackToDetails) props.onBackToDetails();
                    else setLocalStep("details");
                  }}
                  variant="ghost"
                >
                  {t("change")}
                </Button>
              </div>
            </Match>

            <Match when={step() === "checking"}>
              <div class="flex flex-col gap-5 py-2" data-coin-send-state="checking" role="status">
                <ErrorState
                  centered
                  description={
                    props.checkingSlow
                      ? t("checkingSendStill")
                      : t("checkingSendLine")
                  }
                  headingLevel="h2"
                  title={t("checkingSend")}
                  tone="waiting"
                />
                <Button
                  class="w-full"
                  onClick={() => props.onClose?.()}
                  size="lg"
                  variant="outline"
                >
                  {t("close")}
                </Button>
              </div>
            </Match>

            <Match when={step() === "sent"}>
              <div class="flex flex-col gap-5 py-2" data-coin-send-state="sent">
                <ErrorState
                  centered
                  description={
                    props.settled
                      ? t("sentCoinLine", {
                          amount: formatWholeCoins(props.settled.amount),
                          symbol: selectedToken().symbol,
                          to: shortAddress(props.settled.to),
                        })
                      : t("sentLine", {
                          amount: displayAmount(),
                          symbol: selectedToken().symbol,
                          to: shortAddress(displayRecipient()),
                        })
                  }
                  headingLevel="h2"
                  title={t("sent")}
                  tone="done"
                />
                <div class="flex flex-col gap-3">
                  <Button
                    class="w-full"
                    onClick={() => {
                      if (props.onSentDone) props.onSentDone();
                      else props.onClose?.();
                    }}
                    size="lg"
                  >
                    {t("done")}
                  </Button>
                  <Button
                    class="w-full"
                    onClick={() => {
                      if (props.onSentNewSend) {
                        props.onSentNewSend();
                      } else {
                        setAmount("");
                        setTo("");
                        setLocalStep("details");
                      }
                    }}
                    size="lg"
                    variant="outline"
                  >
                    {t("newSend")}
                  </Button>
                </div>
              </div>
            </Match>

            <Match when={step() === "not-sent"}>
              <div class="flex flex-col gap-5 py-2" data-coin-send-state="not-sent">
                <ErrorState
                  centered
                  description={
                    props.notSentMessage ||
                    t("notSentLine", {
                      amount: formatWholeCoins(
                        props.notSentOriginal?.amount || props.notSentAmount || typedAmount(),
                      ),
                      symbol: selectedToken().symbol,
                    })
                  }
                  headingLevel="h2"
                  title={t("notSent")}
                  tone="recoverable"
                />
                <Show when={props.notSentOriginal} keyed>{originalSend}</Show>
                <div class="flex flex-col gap-3">
                  <Button
                    class="w-full"
                    onClick={() => {
                      if (props.onTryAgain) props.onTryAgain();
                      else setLocalStep("details");
                    }}
                    size="lg"
                  >
                    {t("tryAgain")}
                  </Button>
                  <Button
                    class="w-full"
                    onClick={() => props.onClose?.()}
                    size="lg"
                    variant="outline"
                  >
                    {t("cancel")}
                  </Button>
                </div>
              </div>
            </Match>

            <Match when={step() === "unclear" && props.unclear}>
              {(item) => (
                <div
                  class="flex flex-col gap-5 py-2"
                  data-coin-send-state="unclear"
                  data-coin-send-tx={item().txHash ?? ""}
                >
                  <ErrorState
                    centered
                    description={
                      item().txHash
                        ? t("unclearSendLine", {
                            tx: shortAddress(item().txHash!),
                          })
                        : t("unclearBlockLine", {
                            block: item().blockNumber ?? "",
                          })
                    }
                    headingLevel="h2"
                    title={t("unclearSend")}
                    tone="recoverable"
                  />
                  <Show when={item().original} keyed>{originalSend}</Show>
                  <div class="flex flex-col gap-3">
                    <Button
                      class="w-full"
                      onClick={() => {
                        if (props.onUnclearDone) props.onUnclearDone();
                        else props.onClose?.();
                      }}
                      size="lg"
                    >
                      {t("done")}
                    </Button>
                    <Button
                      class="w-full"
                      onClick={() => {
                        if (props.onUnclearNewSend) props.onUnclearNewSend();
                        else setLocalStep("details");
                      }}
                      size="lg"
                      variant="outline"
                    >
                      {t("newSend")}
                    </Button>
                  </div>
                </div>
              )}
            </Match>
          </Switch>
        </div>
      </ModalContent>
    </Modal>
  );
}

export type CoinSwapStep =
  | "details"
  | "waiting"
  | "declined"
  | "failed"
  | "not-confirmed"
  | "done";

export interface CoinSwapSheetProps {
  readonly symbol: string;
  readonly available: number;
  readonly initialAmount?: string;
  readonly initialStep?: CoinSwapStep;
  /** Daily transfer cap for the community coin; when below available, shown under Amount. */
  readonly readyToday?: number;
  /** Estimated USDm returned, e.g. "0.05" or "0.04". */
  readonly quoteUsd?: string;
  /** True when the price changed just before approval; next press approves. */
  readonly priceChanged?: boolean;
  readonly forceMobile?: boolean;
  readonly locale?: LocaleCode;
  readonly onClose?: () => void;
}

const MIN_SWAP_COINS = 10_000;

export function CoinSwapSheet(props: CoinSwapSheetProps) {
  const locale = () => props.locale ?? "en";
  const attrs = () => liveStatusLocaleAttrs(locale());
  const t = (key: CoinWalletKey, values?: Record<string, string>) =>
    coinWalletMessage(locale(), key, values);

  const [amount, setAmount] = createSignal(
    props.initialAmount ?? formatWholeCoins(props.available),
  );
  const [step, setStep] = createSignal<CoinSwapStep>(
    props.initialStep ?? "details",
  );

  const typedAmount = () => parseNumericAmount(amount());
  const hasDailyLimit = () =>
    props.readyToday !== undefined && props.readyToday < props.available;
  const maxMovable = () =>
    hasDailyLimit()
      ? Math.min(props.available, props.readyToday!)
      : props.available;
  const overDailyLimit = () => hasDailyLimit() && typedAmount() > maxMovable();
  const tooLittle = () =>
    props.available < MIN_SWAP_COINS ||
    (typedAmount() > 0 && typedAmount() < MIN_SWAP_COINS);
  const quoteLabel = () => {
    if (props.quoteUsd !== undefined) return props.quoteUsd;
    const usd = (typedAmount() / 48_000) * 0.05;
    return usd.toFixed(2);
  };
  const formattedTyped = () =>
    typedAmount() > 0 ? formatWholeCoins(typedAmount()) : formatWholeCoins(props.available);

  const fillMax = () => setAmount(formatWholeCoins(maxMovable()));

  return (
    <Modal
      forceMobile={props.forceMobile}
      onOpenChange={(open) => {
        if (!open) props.onClose?.();
      }}
      open
    >
      <ModalContent
        class="flex max-h-[88dvh] w-full flex-col gap-5 overflow-y-auto px-5 pb-6 pt-3 focus:outline-none md:max-w-[480px] md:p-6"
        dir={attrs().dir}
        hideCloseButtonOnMobile
        mobileSide="bottom"
      >
        <div class="flex flex-col gap-5" lang={attrs().lang}>
          <div
            aria-hidden="true"
            class="mx-auto h-1.5 w-12 shrink-0 rounded-full bg-border md:hidden"
          />
          <ModalHeader class="text-start">
            <ModalTitle class={step() === "details" ? undefined : "sr-only"}>
              {t("swap")}
            </ModalTitle>
          </ModalHeader>

          <Switch>
            <Match when={step() === "details"}>
              <div class="flex flex-col gap-5">
                <TextField
                  onChange={setAmount}
                  validationState={overDailyLimit() ? "invalid" : "valid"}
                  value={amount()}
                >
                  <div class="flex items-baseline justify-between gap-3">
                    <TextFieldLabel>{t("amount")}</TextFieldLabel>
                    <span class="text-sm tabular-nums text-muted-foreground">
                      {t("available", { amount: formatWholeCoins(props.available) })}
                    </span>
                  </div>
                  <div
                    class={cn(
                      "flex h-11 w-full items-center gap-2 rounded-[var(--radius-lg)] border border-input bg-background ps-4 pe-2 shadow-sm transition-[color,box-shadow,border-color] focus-within:border-border focus-within:ring-1 focus-within:ring-border-soft",
                      overDailyLimit() && "border-destructive focus-within:border-destructive",
                    )}
                  >
                    <TextFieldInput
                      autocomplete="off"
                      class={cn(
                        "h-full min-w-0 flex-1 tabular-nums",
                        attrs().dir === "rtl" && "text-right",
                      )}
                      inputmode="numeric"
                      variant="flat"
                    />
                    <span class="shrink-0 text-sm text-muted-foreground">
                      {props.symbol}
                    </span>
                    <button
                      class="shrink-0 rounded-md bg-secondary px-2.5 py-1 text-sm font-medium text-foreground hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={fillMax}
                      type="button"
                    >
                      {t("max")}
                    </button>
                  </div>
                </TextField>

                <Show when={hasDailyLimit()}>
                  <p
                    aria-live="polite"
                    class={cn(
                      "-mt-3 text-sm leading-5",
                      overDailyLimit()
                        ? "text-destructive-text"
                        : "text-muted-foreground",
                    )}
                    role={overDailyLimit() ? "alert" : undefined}
                  >
                    {t("readyToday", { amount: formatWholeCoins(props.readyToday!) })}
                  </p>
                </Show>

                <Show
                  when={!tooLittle()}
                  fallback={
                    <p class="text-sm leading-5 text-muted-foreground">
                      {t("atLeast", {
                        amount: formatWholeCoins(MIN_SWAP_COINS),
                        symbol: props.symbol,
                      })}
                    </p>
                  }
                >
                  <div class="flex items-center gap-3">
                    <span class="flex-1 text-base text-muted-foreground">
                      {t("youGet")}
                    </span>
                    <span class="flex items-center gap-2" dir="ltr">
                      <CoinTokenIcon kind="usdm" size="xs" />
                      <span class="font-semibold tabular-nums text-foreground">
                        {quoteLabel()} USDm
                      </span>
                    </span>
                  </div>
                </Show>

                <Show when={props.priceChanged && !tooLittle()}>
                  <p class="-mt-2 text-sm leading-5 text-destructive-text" role="alert">
                    {t("priceChanged")}
                  </p>
                </Show>

                <Button
                  class="w-full"
                  disabled={tooLittle() || overDailyLimit() || typedAmount() <= 0}
                  onClick={() => setStep("done")}
                  size="lg"
                >
                  {t("swap")}
                </Button>
              </div>
            </Match>

            <Match when={step() === "waiting"}>
              <div class="py-4" role="status">
                <ErrorState
                  centered
                  description={t("swapPairLine", {
                    amount: formattedTyped(),
                    out: quoteLabel(),
                    symbol: props.symbol,
                  })}
                  headingLevel="h2"
                  title={t("swapping")}
                  tone="waiting"
                />
              </div>
            </Match>

            <Match when={step() === "declined"}>
              <div class="py-2">
                <ErrorState
                  centered
                  description={t("notSwappedLine")}
                  headingLevel="h2"
                  primaryAction={{
                    label: t("tryAgain"),
                    onClick: () => setStep("details"),
                  }}
                  secondaryAction={{
                    label: t("cancel"),
                    onClick: props.onClose,
                  }}
                  title={t("notSwapped")}
                  tone="recoverable"
                />
              </div>
            </Match>

            <Match when={step() === "failed"}>
              <div class="py-2">
                <ErrorState
                  centered
                  description={t("swapFailedLine", {
                    amount: formattedTyped(),
                    symbol: props.symbol,
                  })}
                  headingLevel="h2"
                  primaryAction={{
                    label: t("tryAgain"),
                    onClick: () => setStep("details"),
                  }}
                  title={t("swapFailed")}
                  tone="failed"
                />
              </div>
            </Match>

            <Match when={step() === "not-confirmed"}>
              <div class="py-2">
                <ErrorState
                  centered
                  description={t("swapUnconfirmedLine")}
                  headingLevel="h2"
                  primaryAction={{
                    label: t("checkAgain"),
                    onClick: () => setStep("waiting"),
                  }}
                  title={t("swapUnconfirmed")}
                  tone="uncertain"
                />
              </div>
            </Match>

            <Match when={step() === "done"}>
              <div class="flex flex-col items-center gap-5 pt-1">
                <div class="flex flex-col items-center gap-3 text-center">
                  <IconCheckCircle
                    aria-hidden="true"
                    class="size-12 text-success"
                  />
                  <h2 class="text-2xl font-semibold leading-8 text-foreground">
                    {t("swapAdded", { amount: quoteLabel(), symbol: "USDm" })}
                  </h2>
                </div>
                <Button class="w-full" onClick={props.onClose} size="lg">
                  {t("done")}
                </Button>
              </div>
            </Match>
          </Switch>
        </div>
      </ModalContent>
    </Modal>
  );
}
