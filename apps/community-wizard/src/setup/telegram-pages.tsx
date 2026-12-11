// Connecting the community's own Telegram bot from the installed Wizard once
// the community is live: an optional step before the finish page, and later
// from its Telegram row. Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Connect Telegram". Saving the token is the connection:
// the server checks it with Telegram, keeps it and sets up delivery.
import { Show } from "solid-js";
import { Button, buttonVariants } from "@/components/actions/button/button";
import { IconTelegramLogo } from "@/components/media/icons";
import { cn } from "@/lib/cn";
import { SetupAlert, SetupHeading, SetupKeyForm, SetupRow, SetupShell } from "./setup-shell.tsx";
import type { TelegramError, TelegramRefusal } from "./telegram-step.ts";

export interface TelegramRowProps {
  /** The bot's @username once connected. */
  username?: string;
  onAdd?: () => void;
  onOpen?: () => void;
}

/** The Telegram row under the live address. */
export function TelegramRow(props: TelegramRowProps) {
  return (
    <SetupRow
      addLabel="Add Telegram"
      icon={<IconTelegramLogo class="size-[22px]" />}
      label="Telegram"
      onAdd={props.onAdd}
      onOpen={props.onOpen}
      openLabel={`Telegram bot ${props.username}`}
      value={props.username}
    />
  );
}

const TELEGRAM_ERRORS: Record<TelegramError, string> = {
  empty: "Enter a bot token.",
  rejected: "That token didn’t work. Copy it again.",
  "not-saved": "Not saved. Enter the token again.",
  unreachable: "Couldn’t reach Telegram. Try again.",
  unconfirmed: "Token saved. Couldn’t finish connecting. Check again.",
  unknown: "Couldn’t confirm the save. Check again.",
};
const TELEGRAM_FIELD_ERRORS: TelegramError[] = ["empty", "rejected", "not-saved"];

export interface ConnectTelegramPageProps {
  value: string;
  onInput?: (value: string) => void;
  /** Save, or Check again while `confirming`. */
  onContinue?: () => void;
  /** An earlier save is unfinished, so the action checks it. */
  confirming?: boolean;
  busy?: boolean;
  /** This page's own error, or the runner's. */
  error?: TelegramError | TelegramRefusal;
  onBack?: () => void;
  /** The step before the finish page: finish without Telegram. */
  onSkip?: () => void;
}

export function ConnectTelegramPage(props: ConnectTelegramPageProps) {
  const refusal = () => (typeof props.error === "object" ? props.error : undefined);
  const pageError = () => (typeof props.error === "string" ? props.error : undefined);
  const message = () => refusal()?.message ?? (pageError() && TELEGRAM_ERRORS[pageError()!]);
  const inField = () => pageError() !== undefined && TELEGRAM_FIELD_ERRORS.includes(pageError()!);
  return (
    <SetupShell>
      <SetupKeyForm
        action={props.confirming ? "Check again" : "Save"}
        busy={props.busy}
        code={refusal()?.code}
        error={inField() ? message() : undefined}
        label="Bot token"
        line="Create a bot with BotFather, then copy its token."
        link={{ label: "Open BotFather", href: "https://t.me/BotFather" }}
        note={inField() ? undefined : message()}
        onAction={props.onContinue}
        onBack={props.onBack}
        onInput={props.onInput}
        secondaryAction={props.onSkip ? { label: "Skip", onClick: props.onSkip } : undefined}
        title="Connect Telegram"
        value={props.value}
      />
    </SetupShell>
  );
}

export interface TelegramBotPageProps {
  /** The bot's @username. */
  username: string;
  onBack?: () => void;
  onReplace?: () => void;
  onDisconnect?: () => void;
  disconnecting?: boolean;
  /** Shown when Telegram could not confirm disconnecting; retry stays available. */
  disconnectError?: string;
  /** Shown when a retired bot's webhook deletion still needs confirmation. */
  cleanupPending?: boolean;
  /** Optional override for the cleanup alert text (for example when token custody is missing). */
  cleanupMessage?: string;
  onRetryCleanup?: () => void;
}

/** The connected bot: try it in Telegram, replace it, or disconnect it. */
export function TelegramBotPage(props: TelegramBotPageProps) {
  return (
    <SetupShell>
      <SetupHeading line={props.username} onBack={props.onBack} title="Telegram" />
      <Show when={props.disconnectError}>{(message) => <SetupAlert>{message()}</SetupAlert>}</Show>
      <Show when={!props.disconnectError && props.cleanupPending}>
        <SetupAlert>{props.cleanupMessage ?? "Previous bot webhook wasn’t removed yet. Try again."}</SetupAlert>
      </Show>
      <div class="flex flex-wrap justify-end gap-3 pt-2">
        <Show when={!props.disconnectError && props.cleanupPending && props.onRetryCleanup}>
          {(retry) => (
            <Button
              class="px-6"
              loading={props.disconnecting}
              onClick={retry()}
              size="lg"
              variant="outline"
            >
              Retry cleanup
            </Button>
          )}
        </Show>
        <Button class="px-6" loading={props.disconnecting} onClick={props.onDisconnect} size="lg" variant="outline">
          Disconnect
        </Button>
        <Button
          class="px-6"
          disabled={props.disconnecting || Boolean(props.disconnectError) || Boolean(props.cleanupPending)}
          onClick={props.onReplace}
          size="lg"
          variant="outline"
        >
          Replace
        </Button>
        <a
          class={cn(buttonVariants({ size: "lg" }), "px-6")}
          href={`https://t.me/${props.username.replace(/^@/, "")}`}
          rel="noreferrer"
          target="_blank"
        >
          Open in Telegram
        </a>
      </div>
    </SetupShell>
  );
}
