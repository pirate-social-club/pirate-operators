// Paper Flows/Wallet/Send, for a send made in the wallet itself. The page never
// learns recipient or amount, so the words name neither.
import { Match, Show, Switch } from "solid-js";
import { Button } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { ErrorState, type ErrorStateTone } from "../../ui/error-state.tsx";
import type { HostedSendOutcome } from "../hosted-send.ts";
import { walletStatusMessage, type WalletStatusKey } from "../wallet-status-locale.ts";

type Screen = "opening" | "asked" | "sent" | "declined" | "failed" | "changed" | "unknown";

const SCREENS: Record<Screen, { tone: ErrorStateTone; title: WalletStatusKey; line?: WalletStatusKey }> = {
  opening: { tone: "waiting", title: "sendOpening" },
  asked: { tone: "waiting", title: "sendAsked", line: "sendAskedLine" },
  sent: { tone: "done", title: "sendSent" },
  declined: { tone: "recoverable", title: "sendDeclined", line: "sendDeclinedLine" },
  failed: { tone: "failed", title: "sendFailed", line: "sendFailedLine" },
  changed: { tone: "uncertain", title: "sendUnknown", line: "sendChangedLine" },
  unknown: { tone: "uncertain", title: "sendUnknown", line: "sendUnknownLine" },
};

/** Only what the wallet said for certain is called sent, declined or failed. */
function screenOf(outcome: HostedSendOutcome | undefined): Screen {
  if (outcome?.accountChanged) return "changed";
  if (outcome?.outcome === "cancelled") return "declined";
  if (outcome?.outcome === "approved" && outcome.receipt)
    return outcome.receipt === "success" ? "sent" : "failed";
  return "unknown";
}

export function HostedSendStatus(props: {
  submitting: boolean;
  asked: boolean;
  busy: boolean;
  outcome?: HostedSendOutcome;
  transactionUrl: (hash: string) => string;
  onAgain: () => void;
  onHistory: () => void;
  onClose: () => void;
}) {
  const locale = liveStatusLocale();
  const t = (key: WalletStatusKey) => walletStatusMessage(locale, key);
  const screen = (): Screen =>
    props.submitting ? (props.asked ? "asked" : "opening") : screenOf(props.outcome);
  const shown = () => SCREENS[screen()];
  const line = () => shown().line;
  return (
    <div class="flex flex-1 flex-col gap-4" {...liveStatusLocaleAttrs(locale)}>
      <div class="flex flex-1 flex-col justify-center" role="status">
        <ErrorState
          centered
          headingLevel="h2"
          tone={shown().tone}
          title={t(shown().title)}
          description={line() && t(line()!)}
        >
          <Show when={!props.submitting && props.outcome?.hash}>
            {(hash) => (
              <a
                class="text-base underline underline-offset-4"
                href={props.transactionUrl(hash())}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("sendTransaction")}
              </a>
            )}
          </Show>
        </ErrorState>
      </div>
      <Switch>
        <Match when={screen() === "sent"}>
          <Button size="lg" onClick={() => props.onClose()}>{t("sendDone")}</Button>
        </Match>
        <Match when={screen() === "declined" || screen() === "failed"}>
          <Button size="lg" onClick={() => props.onAgain()}>{t("tryAgain")}</Button>
          <Button size="lg" variant="outline" onClick={() => props.onClose()}>{t("sendCancel")}</Button>
        </Match>
        <Match when={true}>
          <Show when={!props.submitting}>
            <Button size="lg" disabled={props.busy} onClick={() => props.onHistory()}>
              {t("sendHistory")}
            </Button>
          </Show>
          {/* The wallet may never answer. Closing stays possible. */}
          <Button size="lg" variant="outline" onClick={() => props.onClose()}>{t("sendClose")}</Button>
        </Match>
      </Switch>
    </div>
  );
}
