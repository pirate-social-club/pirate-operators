import { Show, createSignal, type ParentProps } from "solid-js";
import { Spinner } from "../design-system.ts";
import { ConnectWalletPage } from "../setup/setup-pages.tsx";
import { SetupField } from "../setup/setup-shell.tsx";
import { Actions, Hint, Step, TextAction } from "./preview-parts.tsx";

const issues = {
  "telegram-token-rejected": "That token didn’t work. Copy it again.",
  "telegram-not-reached": "Couldn’t reach Telegram. Try again.",
  "telegram-save-unconfirmed": "Couldn’t confirm the save. Check again.",
};
/** Children sit between the BotFather link and the token, such as the bot's profile. */
export function LaunchTelegram(
  props: ParentProps<{
    state: "telegram" | keyof typeof issues;
    back: () => void;
    finish: (skipped: boolean) => void;
  }>,
) {
  const [token, setToken] = createSignal("TELEGRAMFIXTURE1");
  const [issue, setIssue] = createSignal(props.state === "telegram" ? undefined : props.state);
  const action = () =>
    issue() === "telegram-save-unconfirmed"
      ? "Check again"
      : issue() === "telegram-not-reached"
        ? "Try again"
        : "Save and continue";
  return (
    <Step
      step="telegram"
      title="Connect Telegram"
      line="Create a bot with BotFather and paste its token here."
      back={props.back}
    >
      <a
        class="self-start font-semibold text-primary-text hover:underline"
        target="_blank"
        rel="noreferrer"
        href="https://t.me/BotFather"
      >
        Open BotFather
      </a>
      {props.children}
      <div class="grid gap-2">
        <SetupField
          type="password"
          label="Bot token"
          value={token()}
          error={issue() === "telegram-token-rejected" ? issues["telegram-token-rejected"] : undefined}
          note={issue() && issue() !== "telegram-token-rejected" ? issues[issue()!] : undefined}
          onInput={(value) => {
            setToken(value);
            setIssue(undefined);
          }}
        />
        <Show when={!issue()}>
          <Hint>Your bot connects when your community goes live.</Hint>
        </Show>
      </div>
      <Actions
        label={action()}
        next={() => props.finish(false)}
        disabled={!token().trim() || issue() === "telegram-token-rejected"}
      >
        <TextAction onClick={() => props.finish(true)}>Skip Telegram</TextAction>
      </Actions>
    </Step>
  );
}

// Static illustration only. Native confirmation stays in the separate MOSS window.
export function WindowPreview(props: { cancel: () => void }) {
  return (
    <>
      <ConnectWalletPage onBack={props.cancel} />
      <div class="fixed inset-0 grid place-items-center bg-black/60 p-5">
        <section
          class="w-full max-w-[420px] rounded-2xl border border-border bg-card"
          aria-label="Account confirmation"
        >
          <div class="border-b border-border-soft px-4 py-3 text-sm text-muted-foreground">
            Account confirmation
          </div>
          <div class="flex flex-col items-center gap-5 p-12 text-center">
            <Spinner class="size-14 text-primary" />
            <p>Confirm with your fingerprint, face or screen lock.</p>
            <TextAction onClick={props.cancel}>Cancel</TextAction>
          </div>
        </section>
      </div>
    </>
  );
}
