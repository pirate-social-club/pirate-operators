import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { StatusPage } from "./setup-states.tsx";
import { domain } from "./setup-story-fixtures.ts";
import { ConnectTelegramPage, TelegramBotPage, TelegramRow } from "./telegram-pages.tsx";

// One story per page of Paper's "Proposed · Connect Telegram" sheet, in order.
const meta = {
  title: "Wizard/Screens/Telegram",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};
const bot = "@harborlightsbot";
const community = { name: "Harbor Lights", communityId: "harbor-lights" };
const token = "TELEGRAMFIXTURE1";

export const LiveTelegram: Story = {
  name: "live-telegram",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <TelegramRow />
    </StatusPage>
  ),
};
export const ConnectTelegram: Story = {
  name: "connect-telegram",
  render: () => <ConnectTelegramPage onBack={back} value={token} />,
};
export const TelegramStep: Story = {
  name: "telegram-step",
  render: () => <ConnectTelegramPage community={community} onSkip={back} value="" />,
};
export const LiveTelegramPending: Story = {
  name: "live-telegram-pending",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <TelegramRow pending onAdd={back} />
    </StatusPage>
  ),
};
export const LiveTelegramReplacement: Story = {
  name: "live-telegram-replacement",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <TelegramRow pending onAdd={back} onOpen={back} username={bot} />
    </StatusPage>
  ),
};
export const LiveTelegramOff: Story = {
  name: "live-telegram-off",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <TelegramRow deliveryOff onOpen={back} />
    </StatusPage>
  ),
};
export const LiveTelegramConnected: Story = {
  name: "live-telegram-connected",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <TelegramRow onOpen={back} username={bot} />
    </StatusPage>
  ),
};
export const TelegramBot: Story = {
  name: "telegram-bot",
  render: () => <TelegramBotPage onBack={back} username={bot} />,
};
export const TelegramTokenRejected: Story = {
  name: "telegram-token-rejected",
  render: () => <ConnectTelegramPage error="rejected" onBack={back} value={token} />,
};
export const TelegramNotReached: Story = {
  name: "telegram-not-reached",
  render: () => <ConnectTelegramPage error="unreachable" onBack={back} value={token} />,
};
export const TelegramNotConfirmed: Story = {
  name: "telegram-not-confirmed",
  render: () => <ConnectTelegramPage confirming error="unconfirmed" onBack={back} value="" />,
};
export const TelegramReplyLost: Story = {
  name: "telegram-reply-lost",
  render: () => <ConnectTelegramPage confirming error="unknown" onSkip={back} value="" />,
};
export const TelegramRefused: Story = {
  name: "telegram-refused",
  render: () => (
    <ConnectTelegramPage
      error={{
        message: "The bot was changed in another tab. Reload and try again.",
        code: "web2_telegram_generation_changed",
        settled: true,
      }}
      onSkip={back}
      value=""
    />
  ),
};
export const TelegramDisconnectError: Story = {
  name: "telegram-disconnect-error",
  render: () => (
    <TelegramBotPage
      deliveryOff
      disconnectError="Couldn’t disconnect from Telegram. Try again."
      onBack={back}
      username={bot}
    />
  ),
};
export const TelegramCleanupPending: Story = {
  name: "telegram-cleanup-pending",
  render: () => (
    <TelegramBotPage
      cleanupPending
      onBack={back}
      onRetryCleanup={back}
      username={bot}
    />
  ),
};
