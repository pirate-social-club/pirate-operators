// Paper Flows/Wallet/Send, for a send made in the wallet itself. The page never
// learns recipient or amount, so the words name neither.
import { Match, Show, Switch } from "solid-js";
import { Button, IconArrowSquareOut, Type } from "../../design-system.ts";
import { liveStatusLocale, liveStatusLocaleAttrs } from "../../live-status-locale.ts";
import { ErrorState, type ErrorStateTone } from "../../ui/error-state.tsx";
import type { HostedSendOutcome } from "../hosted-send.ts";
import { walletStatusMessage, type WalletStatusKey } from "../wallet-status-locale.ts";

type Screen = "opening" | "asked" | "sent" | "failed" | "changed" | "unknown";

const SCREENS: Record<Screen, { tone: ErrorStateTone; title: WalletStatusKey; line?: WalletStatusKey }> = {
  opening: { tone: "waiting", title: "sendOpening" },
  asked: { tone: "waiting", title: "sendAsked", line: "sendAskedLine" },
  sent: { tone: "done", title: "sendSent" },
  failed: { tone: "failed", title: "sendFailed", line: "sendFailedLine" },
  changed: { tone: "uncertain", title: "sendUnknown", line: "sendChangedLine" },
  unknown: { tone: "uncertain", title: "sendUnknown", line: "sendUnknownLine" },
};

/** Only what the wallet said for certain is called sent or failed. */
function screenOf(outcome: HostedSendOutcome | undefined): Screen {
  if (outcome?.accountChanged) return "changed";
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
  const hash = () => (props.submitting ? undefined : props.outcome?.hash);
  /** A failed send says one line, and its transaction opens from the end of it. */
  const inLine = () => (screen() === "failed" ? hash() : undefined);
  return (
    <div class="flex flex-1 flex-col gap-4" {...liveStatusLocaleAttrs(locale)}>
      <div class="flex flex-1 flex-col justify-center" role="status">
        <ErrorState
          centered
          headingLevel="h2"
          tone={shown().tone}
          title={t(shown().title)}
          description={line() && !inLine() ? t(line()!) : undefined}
        >
          <Show when={inLine()}>
            {(sent) => (
              <Type class="text-muted-foreground">
                {t("sendFailedLine")}{" "}
                <a
                  aria-label={t("sendTransaction")}
                  class="inline-flex size-6 items-center justify-center rounded align-middle text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={props.transactionUrl(sent())}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <IconArrowSquareOut aria-hidden="true" class="size-4" />
                </a>
              </Type>
            )}
          </Show>
          <Show when={!inLine() && hash()}>
            {(sent) => (
              <a
                class="inline-flex items-center gap-1.5 whitespace-nowrap text-base underline underline-offset-4"
                href={props.transactionUrl(sent())}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("sendTransaction")}
                <IconArrowSquareOut aria-hidden="true" class="size-4 shrink-0" />
              </a>
            )}
          </Show>
        </ErrorState>
      </div>
      <Switch>
        <Match when={screen() === "sent"}>
          <Button size="lg" onClick={() => props.onClose()}>{t("sendDone")}</Button>
        </Match>
        <Match when={screen() === "failed"}>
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
