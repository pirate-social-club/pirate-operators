// Connecting the community's own Telegram bot from the installed Wizard once
// the community is live: an optional step before the finish page, and later
// from its Telegram row. Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Connect Telegram". Saving the token is the connection:
// the server checks it with Telegram, keeps it and sets up delivery.
import { Show, type ParentProps } from "solid-js";
import { Button, buttonVariants, cn } from "../design-system.ts";
import { CommunityIdentityCard } from "./community-images.tsx";
import { isArabic, SetupHeading, SetupKeyForm, SetupShell } from "./setup-shell.tsx";
import { botName } from "./settings-values.ts";
import type { TelegramError, TelegramRefusal } from "./telegram-step.ts";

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
  /** Confirm taking over a bot already pointing to another site. */
  onTakeOver?: () => void;
  onBack?: () => void;
  /** The step before the finish page: finish without Telegram. */
  onSkip?: () => void;
}

export function ConnectTelegramPage(props: ConnectTelegramPageProps) {
  const refusal = () => (typeof props.error === "object" ? props.error : undefined);
  const pageError = () => (typeof props.error === "string" ? props.error : undefined);
  const ar = () => isArabic();
  const otherWebhook = () => refusal()?.otherWebhook;
  const message = () =>
    otherWebhook()
      ? ar()
        ? `هذا البوت يرسل الرسائل بالفعل إلى ${otherWebhook()}. استخدم بوتًا آخر.`
        : `This bot already sends messages to ${otherWebhook()}. Use another bot.`
      : refusal()?.message ?? (pageError() && TELEGRAM_ERRORS[pageError()!]);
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
      <Show when={otherWebhook() ? props.onTakeOver : undefined}>
        {(takeOver) => (
          <div class="flex flex-wrap items-center justify-end gap-3" dir={ar() ? "rtl" : undefined} lang={ar() ? "ar" : undefined}>
            <span class="text-sm text-muted-foreground">{ar() ? "هل توقّف الموقع القديم؟" : "Is the old site gone?"}</span>
            <Button disabled={props.busy} onClick={takeOver()} size="sm" type="button" variant="outline">
              {ar() ? "استخدم هذا البوت" : "Use this bot"}
            </Button>
          </div>
        )}
      </Show>
      <p class="text-sm text-muted-foreground" dir={ar() ? "rtl" : undefined} lang={ar() ? "ar" : undefined}>
        {ar() ? "يحتاج كل مجتمع إلى بوت خاص به." : "Each community needs its own bot."}
      </p>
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
  polling?: "connected" | "declined" | "conflict" | "stopped";
  /** The bot's username, with or without "@". */
  username: string;
  onBack?: () => void;
  onReplace?: () => void;
  onDisconnect?: () => void;
  disconnecting?: boolean;
  deliveryOff?: boolean;
  pending?: boolean;
  /** Telegram could not confirm disconnecting; Try again stays available. */
  disconnectFailed?: boolean;
  /** Another window replaced the bot before a disconnect took effect. */
  changed?: boolean;
  /** Shown when a retired bot's webhook deletion still needs confirmation. */
  cleanupPending?: boolean;
  /** The server no longer has the token, so only the owner can revoke the bot. */
  tokenMissing?: boolean;
  onRetryCleanup?: () => void;
}

const BOTFATHER = { label: "BotFather", href: "https://t.me/BotFather" };

/** The connected bot: open it in Telegram, replace it, or disconnect it. */
export function TelegramBotPage(props: ParentProps<TelegramBotPageProps>) {
  const ar = () => isArabic();
  const name = () => botName(props.username);
  const cleaning = () => !props.disconnectFailed && Boolean(props.cleanupPending);
  const error = () => {
    if (props.disconnectFailed)
      return props.tokenMissing
        ? { before: `Couldn’t disconnect ${name()}. Revoke it in `, link: BOTFATHER, after: "." }
        : `Couldn’t disconnect ${name()}.`;
    if (props.polling === "stopped") return "The site isn’t receiving Telegram messages.";
    if (props.polling === "declined") return TELEGRAM_ERRORS.rejected;
    if (props.polling === "conflict") return "Another connection is using this bot. Stop it and reconnect.";
    if (!cleaning()) return undefined;
    return props.tokenMissing
      ? { before: "The previous bot is still connected. Revoke it in ", link: BOTFATHER, after: "." }
      : "The previous bot is still connected.";
  };
  return (
    <SetupShell>
      <SetupHeading
        error={error()}
        line={props.polling === "connected" && !props.disconnectFailed ? name() + " · Connected" : name()}
        onBack={props.onBack}
        title="Telegram"
      />
      <Show when={props.changed && !props.disconnectFailed && !cleaning()}>
        <p
          class="text-sm leading-5 text-destructive-text"
          dir={ar() ? "rtl" : undefined}
          lang={ar() ? "ar" : undefined}
          role="alert"
        >
          {ar() ? "تغيّر البوت في نافذة أخرى." : "The bot was changed in another window."}
        </p>
      </Show>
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
            href={`https://t.me/${name()}`}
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
