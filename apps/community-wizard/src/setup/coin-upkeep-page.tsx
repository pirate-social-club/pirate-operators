// Community coin upkeep page opened from Settings: status, post-launch copy
// prompt, update/return holds, chain check, and operator pause/resume.
// Supports English and Arabic as in #705 (`?lang=ar` or `locale="ar"`).
import { Show } from "solid-js";
import { Button } from "../design-system.ts";
import type {
  Web2CoinUpkeepOutcome,
  Web2CoinUpkeepView,
} from "../../server/web2-coin-upkeep.ts";
import {
  coinUpkeepMessage,
  formatCoinChainSummary,
  type CoinUpkeepKey,
  type CoinUpkeepLocale,
} from "./coin-upkeep-locale.ts";
import { formatCoinLabel } from "./coin-locale.ts";
import { AddressFact, SettingsFact, SettingsFacts } from "./settings-facts.tsx";
import { backupCopyTime } from "./settings-values.ts";
import {
  isArabic,
  SetupAlert,
  SetupErrorCode,
  SetupHeading,
  SetupShell,
} from "./setup-shell.tsx";

export type CoinReconcileResult = Extract<
  Web2CoinUpkeepOutcome,
  { action: "coin-delivery-reconcile" }
>;

export interface CoinUpkeepPageProps {
  coin: Web2CoinUpkeepView;
  locale?: CoinUpkeepLocale;
  busy?: boolean;
  reconciling?: boolean;
  reconcileResult?: CoinReconcileResult | null;
  error?: { message: string; code?: string };
  onBack?: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onReconcile?: () => void;
  onCheckReturn?: () => void;
}

export function CoinUpkeepPage(props: CoinUpkeepPageProps) {
  const locale = (): CoinUpkeepLocale =>
    props.locale ?? (isArabic() ? "ar" : "en");
  const ar = () => locale() === "ar";
  const t = (key: CoinUpkeepKey, values?: Record<string, string>) =>
    coinUpkeepMessage(locale(), key, values);
  const symbolLabel = () => {
    const sym = props.coin.coin?.symbol ?? props.coin.foundOnChain?.symbol;
    return sym ? `$${sym}` : t("coinRow");
  };

  const statusText = () => {
    const c = props.coin;
    if (c.status === "key-missing") return t("statusKeyMissing");
    if (c.returnCheck === "coin-found-key-matches") return t("statusFoundOnChain");
    if (c.status === "unknown") {
      return c.error || c.returnCheck === "chain-unreachable"
        ? t("statusUnavailable")
        : t("statusUnknown");
    }
    if (!c.available) return t("statusUnavailable");
    if (c.status === "not-set-up") return t("statusNotSetUp");
    if (c.status === "not-finished") return t("statusNotFinished");
    if (c.deliveryPaused) return t("statusPaused");
    if (c.deliveryHeld) {
      if (c.deliveryHoldReason === "restore") return t("statusHeldRestore");
      if (c.deliveryHoldReason === "return") return t("statusHeldReturn");
      return t("statusHeldUpgrade");
    }
    return t("statusActive");
  };

  const quietUnselectedReturn = () =>
    props.coin.returnCheck === "chain-unreachable" &&
    props.coin.hasLocalState === false;

  const leadLine = () => {
    const c = props.coin;
    if (c.status === "key-missing") {
      return t("keyMissingLine", { symbol: symbolLabel() });
    }
    if (c.returnCheck === "coin-found-key-matches") {
      return t("keyMatchesOnReturnLine", { symbol: symbolLabel() });
    }
    if (c.returnCheck === "chain-unreachable" && !quietUnselectedReturn()) {
      return t("returnUnreachableLine");
    }
    if (c.status === "unknown") {
      return c.error ? t("unavailableLine") : t("unknownCheckingLine");
    }
    if (!c.available) return t("unavailableLine");
    if (c.status === "not-set-up") {
      return c.returnCheck === "confirmed-absent"
        ? t("returnAbsentNotice")
        : t("notSetUpLine");
    }
    if (c.status === "not-finished") return t("notFinishedLine");
    if (c.deliveryPaused) return t("pausedLine");
    if (c.deliveryHeld) {
      if (c.deliveryHoldReason === "restore") return t("heldRestoreLine");
      if (c.deliveryHoldReason === "return") return t("heldReturnLine");
      return t("heldUpgradeLine");
    }
    return t("liveLine", { symbol: symbolLabel() });
  };

  const title = () =>
    props.coin.status === "key-missing" ? t("keyMissingTitle") : t("pageTitle");

  const headingError = () => {
    if (props.error?.message) return props.error.message;
    if (props.coin.status === "key-missing") {
      return t("keyMissingLine", { symbol: symbolLabel() });
    }
    if (props.coin.returnCheck === "chain-unreachable" && !quietUnselectedReturn()) {
      return t("returnUnreachableLine");
    }
    if (props.coin.available && props.coin.status === "live" && props.coin.copyNeededAfterLaunch) {
      return t("copyNeededAlert", { symbol: symbolLabel() });
    }
    return undefined;
  };

  const lastRunText = () => {
    const last = props.coin.lastDelivery;
    if (!last) return t("lastRunNone");
    return t("lastRunDetail", {
      time: backupCopyTime(last.at * 1000),
      waiting: String(last.waitingCount),
      failed: String(last.failedCount),
    });
  };

  const chainSummary = () => {
    const result = props.reconcileResult;
    if (!result) return undefined;
    return formatCoinChainSummary(result, locale());
  };

  const isLive = () => props.coin.available && props.coin.status === "live";
  const showReturnCheckButton = () =>
    Boolean(
      props.onCheckReturn &&
        (props.coin.returnCheck === "chain-unreachable" ||
          props.coin.returnCheck === "coin-found-key-matches"),
    );
  const returnCheckButtonLabel = () =>
    props.coin.returnCheck === "chain-unreachable"
      ? t("tryAgainButton")
      : t("checkChainButton");
  const disabled = () => Boolean(props.busy || props.reconciling);

  return (
    <SetupShell>
      <div
        class="flex flex-col gap-5"
        dir={ar() ? "rtl" : undefined}
        lang={ar() ? "ar" : undefined}
      >
        <SetupHeading
          error={headingError()}
          line={
            headingError() === leadLine() ? undefined : leadLine()
          }
          onBack={props.onBack}
          title={title()}
        />

        <Show when={props.error?.message && props.coin.available && props.coin.status === "live" && props.coin.copyNeededAfterLaunch}>
          <SetupAlert>{t("copyNeededAlert", { symbol: symbolLabel() })}</SetupAlert>
        </Show>

        <Show when={props.error?.code ?? (!props.coin.available && props.coin.error ? props.coin.error : undefined)}>
          {(code) => <SetupErrorCode code={code()} />}
        </Show>

        <SettingsFacts label={t("factsLabel")}>
          <Show when={props.coin.coin ?? props.coin.foundOnChain}>
            {(meta) => (
              <SettingsFact
                label={t("factCoin")}
                value={formatCoinLabel(meta().name, meta().symbol, locale())}
              />
            )}
          </Show>
          <SettingsFact label={t("factStatus")} value={statusText()} />
          <Show when={isLive()}>
            <SettingsFact label={t("factLastRun")} value={lastRunText()} />
          </Show>
          <Show when={chainSummary()}>
            {(text) => <SettingsFact label={t("factChain")} value={text()} />}
          </Show>
          <Show when={props.coin.foundOnChain?.address}>
            {(address) => <AddressFact address={address()} />}
          </Show>
        </SettingsFacts>

        <Show when={isLive() && !props.coin.deliveryPaused}>
          <p class="text-sm leading-5 text-muted-foreground">{t("pauseScopeNote")}</p>
        </Show>

        <Show when={isLive()}>
          <div class="flex flex-wrap justify-end gap-3 pt-1">
            <Show when={props.onReconcile}>
              <Button
                class="px-5"
                disabled={disabled()}
                loading={props.reconciling}
                onClick={props.onReconcile}
                size="lg"
                type="button"
                variant="outline"
              >
                {t("checkChainButton")}
              </Button>
            </Show>
            <Show
              when={props.coin.deliveryPaused}
              fallback={
                <Button
                  class="px-6"
                  disabled={disabled()}
                  loading={props.busy}
                  onClick={props.onPause}
                  size="lg"
                  type="button"
                  variant="outline"
                >
                  {props.busy ? t("oneMoment") : t("pauseButton")}
                </Button>
              }
            >
              <Button
                class="px-6"
                disabled={disabled()}
                loading={props.busy}
                onClick={props.onResume}
                size="lg"
                type="button"
              >
                {props.busy ? t("oneMoment") : t("resumeButton")}
              </Button>
            </Show>
          </div>
        </Show>

        <Show when={showReturnCheckButton()}>
          <Show when={quietUnselectedReturn()}>
            <p class="text-sm leading-5 text-muted-foreground">
              {t("returnQuietUnreachableNote")}
            </p>
          </Show>
          <div class="flex justify-end pt-1">
            <Button
              class="px-6"
              disabled={disabled()}
              loading={props.reconciling}
              onClick={props.onCheckReturn}
              size="lg"
              type="button"
            >
              {returnCheckButtonLabel()}
            </Button>
          </div>
        </Show>
      </div>
    </SetupShell>
  );
}
