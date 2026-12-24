import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { CommunityPreview } from "./community-preview.tsx";

const meta = {
  id: "wizard-screens-community-preview-options",
  title: "Wizard/Screens/Community preview (prototype)/Options",
  tags: ["screen"],
  component: CommunityPreview,
} satisfies Meta<typeof CommunityPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const EditFirstYearPrices: Story = {
  name: "edit-first-year-prices",
  args: { start: "edit-first-year-prices" },
};
export const ReviewPaidUsernames: Story = {
  name: "review-paid-usernames",
  args: { start: "review-paid-usernames" },
};
export const HandshakeRecords: Story = { name: "handshake-records", args: { start: "handshake-records" } };
export const UsernamesAwaitingApproval: Story = {
  name: "usernames-awaiting-approval",
  args: { start: "usernames-awaiting-approval" },
};
export const UsernamesNeedHandshake: Story = {
  name: "usernames-need-handshake",
  args: { start: "usernames-need-handshake" },
};
export const EditRenewal: Story = { name: "edit-renewal", args: { start: "edit-renewal" } };
export const ReserveUsernames: Story = { name: "reserve-usernames", args: { start: "reserve-usernames" } };
export const MossWindow: Story = { name: "moss-window", args: { start: "moss-window" } };
export const ReviewTelegramSkipped: Story = {
  name: "review-telegram-skipped",
  args: { start: "review-telegram-skipped" },
};
export const Settings: Story = { name: "settings", args: { start: "settings" } };
export const SettingsTelegramSkipped: Story = {
  name: "settings-telegram-skipped",
  args: { start: "settings-telegram-skipped" },
};
export const ConnectTelegram: Story = { name: "connect-telegram", args: { start: "connect-telegram" } };
export const TelegramBot: Story = { name: "telegram-bot", args: { start: "telegram-bot" } };
export const TelegramNotConfirmed: Story = {
  name: "telegram-not-confirmed",
  args: { start: "telegram-not-confirmed" },
};
export const TelegramReplyLost: Story = {
  name: "telegram-reply-lost",
  args: { start: "telegram-reply-lost" },
};
export const TelegramRefused: Story = { name: "telegram-refused", args: { start: "telegram-refused" } };
export const TelegramDisconnectError: Story = {
  name: "telegram-disconnect-error",
  args: { start: "telegram-disconnect-error" },
};
export const TelegramCleanupPending: Story = {
  name: "telegram-cleanup-pending",
  args: { start: "telegram-cleanup-pending" },
};
