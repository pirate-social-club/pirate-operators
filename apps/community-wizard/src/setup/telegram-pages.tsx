// Connecting the community's own Telegram bot from the installed Wizard once
// the community is live: an optional step before the finish page, and later
// from its Telegram row. Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Connect Telegram". Saving the token is the connection:
// the server checks it with Telegram, keeps it and sets up delivery.
import { Show, type ParentProps } from "solid-js";
import { Button, buttonVariants, cn, IconTelegramLogo } from "../design-system.ts";
import { CommunityIdentityCard } from "./community-images.tsx";
import { SetupHeading, SetupKeyForm, SetupRow, SetupShell } from "./setup-shell.tsx";
import type { TelegramError, TelegramRefusal } from "./telegram-step.ts";

export interface TelegramRowProps {
  /** The bot's @username once connected. */
  username?: string;
  pending?: boolean;
  deliveryOff?: boolean;
  cleanupPending?: boolean;
  onAdd?: () => void;
  onOpen?: () => void;
}

/** The Telegram row under the live address. */
export function TelegramRow(props: TelegramRowProps) {
  const action = () => {
    if (props.deliveryOff) return { label: "Telegram off", text: "Review", name: "Review Telegram disconnect" };
    if (props.pending) return { label: "Telegram pending", text: "Resume", name: "Resume Telegram setup" };
    return { label: "Telegram", name: "Add Telegram" };
  };
  return (
    <div class="flex flex-col gap-3 [&_.truncate]:whitespace-normal [&_.truncate]:wrap-anywhere">
      <SetupRow
        addLabel={action().name}
        addIcon={!action().text}
        addText={action().text}
        icon={<IconTelegramLogo class="size-[22px]" />}
        label={action().label}
        onAdd={props.deliveryOff ? props.onOpen : props.onAdd}
        onOpen={props.onOpen}
        openLabel={`Telegram bot ${props.username}`}
        value={props.deliveryOff ? undefined : props.username}
      />
      <Show when={props.username && !props.deliveryOff && props.pending}>
        <Button onClick={props.onAdd} size="sm" variant="outline">Resume Telegram setup</Button>
      </Show>
      <Show when={props.username && !props.deliveryOff && props.cleanupPending}>
        <p class="text-sm text-muted-foreground">The previous bot is still connected. Open this one to disconnect it.</p>
      </Show>
    </div>
  );
}

const TELEGRAM_ERRORS: Record<TelegramError, string> = {
  empty: "Enter a bot token.",
  rejected: "That token didn’t work. Copy it again.",
  "not-saved": "Not saved. Enter the token again.",
  unreachable: "Couldn’t reach Telegram.",
  unconfirmed: "Token saved. Couldn’t finish connecting.",
  unknown: "Couldn’t confirm the save.",
};
const TELEGRAM_FIELD_ERRORS: TelegramError[] = ["empty", "rejected", "not-saved"];

export interface ConnectTelegramPageProps {
  community?: { name: string; communityId: string; avatarSrc?: string };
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
  /** Only a fresh page shows the bot that is connected now. */
  const outdated = () => refusal()?.code === "web2_telegram_generation_changed";
  return (
    <SetupShell>
      <SetupKeyForm
        action={
          outdated() ? "Reload" : props.confirming ? "Check again" : pageError() === "unreachable" ? "Try again" : "Save"
        }
        busy={props.busy}
        code={outdated() ? undefined : refusal()?.code}
        error={inField() ? message() : undefined}
        label="Bot token"
        line={{
          before: "Create a bot with ",
          link: BOTFATHER,
          after: ", then copy its token.",
        }}
        note={outdated() ? "The bot was changed in another tab." : inField() ? undefined : message()}
        onAction={outdated() ? () => window.location.reload() : props.onContinue}
        onBack={props.onBack}
        onInput={props.onInput}
        secondaryAction={props.onSkip ? { label: "Skip", onClick: props.onSkip } : undefined}
        title="Connect Telegram"
        value={props.value}
      />
      <Show when={props.community}>
        {(community) => (
          <div class="grid gap-2">
            <CommunityIdentityCard
              label="Community profile"
              name={community().name}
              communityId={community().communityId}
              avatarSrc={community().avatarSrc}
              detail="Community"
            />
            <p class="text-sm text-muted-foreground">Set the bot name and photo in BotFather to match your community.</p>
          </div>
        )}
      </Show>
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
  deliveryOff?: boolean;
  pending?: boolean;
  /** Telegram could not confirm disconnecting; Try again stays available. */
  disconnectFailed?: boolean;
  /** Shown when a retired bot's webhook deletion still needs confirmation. */
  cleanupPending?: boolean;
  /** The server no longer has the token, so only the owner can revoke the bot. */
  tokenMissing?: boolean;
  onRetryCleanup?: () => void;
}

const BOTFATHER = { label: "BotFather", href: "https://t.me/BotFather" };

/** The connected bot: open it in Telegram, replace it, or disconnect it. */
export function TelegramBotPage(props: ParentProps<TelegramBotPageProps>) {
  const cleaning = () => !props.disconnectFailed && Boolean(props.cleanupPending);
  const error = () => {
    if (props.disconnectFailed)
      return props.tokenMissing
        ? { before: `Couldn’t disconnect ${props.username}. Revoke it in `, link: BOTFATHER, after: "." }
        : `Couldn’t disconnect ${props.username}.`;
    if (!cleaning()) return undefined;
    return props.tokenMissing
      ? { before: "The previous bot is still connected. Revoke it in ", link: BOTFATHER, after: "." }
      : "The previous bot is still connected.";
  };
  return (
    <SetupShell>
      <SetupHeading
        error={error()}
        line={props.username}
        onBack={props.onBack}
        title="Telegram"
      />
      {props.children}
      <div class="flex flex-wrap justify-end gap-3 pt-2">
        <Show when={!props.disconnectFailed}>
          <Button class="px-6" disabled={props.disconnecting} onClick={props.onDisconnect} size="lg" variant="outline">
            Disconnect
          </Button>
        </Show>
        <Show when={!cleaning()}>
          {/* A new bot has to wait until this one is disconnected. */}
          <Button
            class="px-6"
            disabled={props.disconnecting || props.deliveryOff}
            onClick={props.onReplace}
            size="lg"
            variant="outline"
          >
            {props.pending ? "Resume Telegram setup" : "Replace"}
          </Button>
        </Show>
        {/* A bot that is switched off would not answer. */}
        <Show when={!props.disconnectFailed}>
          <a
            class={cn(buttonVariants({ size: "lg", variant: "outline" }), "px-6")}
            href={`https://t.me/${props.username.replace(/^@/, "")}`}
            rel="noreferrer"
            target="_blank"
          >
            Open in Telegram
          </a>
        </Show>
        <Show when={props.disconnectFailed || cleaning()}>
          <Button
            class="px-7"
            loading={props.disconnecting}
            onClick={cleaning() ? props.onRetryCleanup : props.onDisconnect}
            size="lg"
          >
            Try again
          </Button>
        </Show>
      </div>
    </SetupShell>
  );
}
