// Connecting the community's own Telegram bot from the installed Wizard once
// the community is live. Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Connect Telegram". Saving the token is the connection:
// the server checks it with Telegram, keeps it and sets up delivery.
import { Button, buttonVariants } from "@/components/actions/button/button";
import { IconTelegramLogo } from "@/components/media/icons";
import { cn } from "@/lib/cn";
import { SetupHeading, SetupKeyForm, SetupRow, SetupShell } from "./setup-shell.tsx";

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

const TELEGRAM_ERRORS = {
  rejected: "That token didn’t work. Copy it again.",
  unreachable: "Couldn’t reach Telegram. Try again.",
  unconfirmed: "Token saved. Couldn’t finish connecting. Check again.",
} as const;
export type TelegramError = keyof typeof TELEGRAM_ERRORS;

export interface ConnectTelegramPageProps {
  value: string;
  onInput?: (value: string) => void;
  /** Save, or Check again after "unconfirmed". */
  onContinue?: () => void;
  busy?: boolean;
  error?: TelegramError;
  onBack?: () => void;
}

export function ConnectTelegramPage(props: ConnectTelegramPageProps) {
  return (
    <SetupShell>
      <SetupKeyForm
        action={props.error === "unconfirmed" ? "Check again" : "Save"}
        busy={props.busy}
        error={props.error === "rejected" ? TELEGRAM_ERRORS.rejected : undefined}
        label="Bot token"
        line="Create a bot with BotFather, then copy its token."
        link={{ label: "Open BotFather", href: "https://t.me/BotFather" }}
        note={props.error && props.error !== "rejected" ? TELEGRAM_ERRORS[props.error] : undefined}
        onAction={props.onContinue}
        onBack={props.onBack}
        onInput={props.onInput}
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
  onDisconnect?: () => void;
  disconnecting?: boolean;
}

/** The connected bot: try it in Telegram, or disconnect it. */
export function TelegramBotPage(props: TelegramBotPageProps) {
  return (
    <SetupShell>
      <SetupHeading line={props.username} onBack={props.onBack} title="Telegram" />
      <div class="flex justify-end gap-3 pt-2">
        <Button class="px-7" loading={props.disconnecting} onClick={props.onDisconnect} size="lg" variant="outline">
          Disconnect
        </Button>
        <a
          class={cn(buttonVariants({ size: "lg" }), "px-7")}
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
