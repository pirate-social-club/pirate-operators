import { createSignal } from "solid-js";
import { SetupField } from "../setup/setup-shell.tsx";
import { StoragePage } from "../setup/setup-pages.tsx";
import { SpeechPage, type SpeechPageProps } from "../setup/speech-pages.tsx";
import { ConnectTelegramPage, TelegramBotPage } from "../setup/telegram-pages.tsx";
import type { Screen } from "./screens.ts";

const storageErrors = {
  "key-rejected": "rejected",
  "storage-not-checked": "unreachable",
  "storage-saved-not-checked": "saved-unchecked",
} as const;
const speechErrors = {
  "speech-key-rejected": { declined: { reason: "invalid_key" } },
  "speech-key-missing-permissions": {
    declined: { reason: "missing_permission", missing: ["speech_to_text", "forced_alignment"] },
  },
  "speech-key-no-credits": { declined: { reason: "no_credits" } },
  "speech-not-checked": "unreachable",
  "speech-save-unconfirmed": "unconfirmed",
  "speech-key-revoked": { declined: { reason: "invalid_key" }, saved: true },
  "speech-saved-not-checked": "saved-unchecked",
} satisfies Record<string, SpeechPageProps["error"]>;

// A key lives only as long as this screen. The fixture never contacts a service.
export function KeyPreview(props: {
  screen: "storage" | "speech" | keyof typeof storageErrors | keyof typeof speechErrors;
  go: (s: Screen) => void;
  /** Where Speech goes back to: the usernames pages before it. */
  back: () => void;
}) {
  const { screen, go } = props;
  const [value, input] = createSignal("EXAMPLEFIXTURE01");
  const [edited, setEdited] = createSignal(false);
  const onInput = (v: string) => {
    input(v);
    setEdited(true);
  };
  if (screen === "storage" || screen in storageErrors)
    return (
      <StoragePage
        value={value()}
        onInput={onInput}
        onBack={() => go("name")}
        error={
          edited() || screen === "storage" ? undefined : storageErrors[screen as keyof typeof storageErrors]
        }
        onContinue={() => go("domains")}
      />
    );
  const next = () => go("telegram");
  return (
    <SpeechPage
      value={value()}
      onInput={onInput}
      onBack={props.back}
      error={edited() || screen === "speech" ? undefined : speechErrors[screen as keyof typeof speechErrors]}
      confirming={screen === "speech-save-unconfirmed"}
      onCheckSaved={
        screen === "speech-key-revoked" || screen === "speech-saved-not-checked" ? next : undefined
      }
      onContinue={next}
    />
  );
}

export const bot = "@harborlightsbot";
export function BotPreview(props: {
  screen:
    | "connect-telegram"
    | "telegram-bot"
    | "telegram-not-confirmed"
    | "telegram-reply-lost"
    | "telegram-refused"
    | "telegram-disconnect-error"
    | "telegram-cleanup-pending";
  go: (s: Screen) => void;
}) {
  const { screen, go } = props;
  const live = () => go("live");
  const skip = () => go("live-telegram-skipped");
  const [token, setToken] = createSignal("TELEGRAMFIXTURE1");
  if (
    screen === "telegram-bot" ||
    screen === "telegram-disconnect-error" ||
    screen === "telegram-cleanup-pending"
  )
    return (
      <TelegramBotPage
        username={bot}
        onBack={live}
        onDisconnect={skip}
        onReplace={() => go("connect-telegram")}
        disconnectError={
          screen === "telegram-disconnect-error" ? "Couldn’t disconnect from Telegram. Try again." : undefined
        }
        cleanupPending={screen === "telegram-cleanup-pending"}
        cleanupMessage="The previous bot is still connected."
        onRetryCleanup={() => go("telegram-bot")}
      >
        <SetupField label="Bot token" type="password" value="TELEGRAMFIXTURE1" optional disabled />
      </TelegramBotPage>
    );
  const canSkip = screen === "telegram-reply-lost" || screen === "telegram-refused";
  return (
    <ConnectTelegramPage
      value={token()}
      onInput={setToken}
      onContinue={live}
      onBack={canSkip ? undefined : skip}
      onSkip={canSkip ? skip : undefined}
      confirming={screen === "telegram-not-confirmed" || screen === "telegram-reply-lost"}
      error={
        screen === "telegram-not-confirmed"
          ? "unconfirmed"
          : screen === "telegram-reply-lost"
            ? "unknown"
            : screen === "telegram-refused"
              ? {
                  message: "The bot was changed in another tab. Reload and try again.",
                  code: "web2_telegram_generation_changed",
                  settled: true,
                }
              : undefined
      }
    />
  );
}
