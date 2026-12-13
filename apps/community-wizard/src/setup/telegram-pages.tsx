// Connecting the community's own Telegram bot from the installed Wizard once
// the community is live: an optional step before the finish page, and later
// from its Telegram row. Reference: Paper "Pirate", Community setup page,
// sheet "Proposed · Connect Telegram". Saving the token is the connection:
// the server checks it with Telegram, keeps it and sets up delivery.
import { Show, type ParentProps } from "solid-js";
import { Button, IconTelegramLogo, buttonVariants, cn } from "../design-system.ts";
import { CommunityIdentityCard } from "./community-images.tsx";
import { SetupAlert, SetupHeading, SetupKeyForm, SetupRow, SetupShell } from "./setup-shell.tsx";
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
    return { label: "Telegram", text: "Add", name: "Add Telegram" };
  };
  return (
    <div class="flex flex-col gap-3 [&_.truncate]:whitespace-normal [&_.truncate]:wrap-anywhere">
      <SetupRow
        addLabel={action().name}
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
        <p class="text-sm text-muted-foreground">Open the bot to finish removing the previous webhook.</p>
      </Show>
    </div>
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
  return (
    <SetupShell>
      <SetupKeyForm
        action={props.confirming ? "Check again" : "Save"}
        busy={props.busy}
        code={refusal()?.code}
        error={inField() ? message() : undefined}
        label="Bot token"
        line="People can study songs in Telegram without a Pirate account. Create a bot in BotFather and paste its token here."
        link={{ label: "Open BotFather", href: "https://t.me/BotFather" }}
        note={inField() ? undefined : message()}
        onAction={props.onContinue}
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
  /** Shown when Telegram could not confirm disconnecting; retry stays available. */
  disconnectError?: string;
  /** Shown when a retired bot's webhook deletion still needs confirmation. */
  cleanupPending?: boolean;
  /** Optional override for the cleanup alert text (for example when token custody is missing). */
  cleanupMessage?: string;
  onRetryCleanup?: () => void;
}

/** The connected bot: try it in Telegram, replace it, or disconnect it. */
export function TelegramBotPage(props: ParentProps<TelegramBotPageProps>) {
  return (
    <SetupShell>
      <SetupHeading line={props.username} onBack={props.onBack} title="Telegram" />
      {props.children}
      <p class="text-base leading-6 text-muted-foreground">
        {props.deliveryOff
          ? "Local delivery is off. Finish disconnecting to remove the webhook."
          : "Send /start to the bot in Telegram to try a song without a Pirate account."}
      </p>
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
          {props.pending ? "Resume Telegram setup" : "Replace"}
        </Button>
        <Show when={!props.deliveryOff}>
          <a
            class={cn(buttonVariants({ size: "lg" }), "px-6")}
            href={`https://t.me/${props.username.replace(/^@/, "")}`}
            rel="noreferrer"
            target="_blank"
          >
            Open in Telegram
          </a>
        </Show>
      </div>
    </SetupShell>
  );
}
