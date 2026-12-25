import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ConnectTelegramPage, TelegramBotPage } from "./telegram-pages.tsx";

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

export const ConnectTelegram: Story = {
  name: "connect-telegram",
  render: () => <ConnectTelegramPage onBack={back} value={token} />,
};
export const TelegramStep: Story = {
  name: "telegram-step",
  render: () => <ConnectTelegramPage community={community} onSkip={back} value="" />,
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
export const TelegramBotInUse: Story = {
  name: "telegram-bot-in-use",
  render: () => (
    <ConnectTelegramPage
      error={{ message: "", settled: true, otherWebhook: "other.example" }}
      onBack={back}
      onTakeOver={back}
      value={token}
    />
  ),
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
      disconnectFailed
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
