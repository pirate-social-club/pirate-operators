import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { IdentityPreview } from "./identity-preview.tsx";

// Proposed frames: community avatar and cover beside the name, and the bot
// profile on the Telegram step. Not yet on the approved Paper board.
const meta = {
  id: "wizard-screens-community-preview-identity",
  title: "Wizard/Screens/Community preview (prototype)/Identity",
  tags: ["screen"],
  component: IdentityPreview,
} satisfies Meta<typeof IdentityPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NameImages: Story = { name: "name-images", args: { start: "name-images" } };
export const NameImagesAdded: Story = { name: "name-images-added", args: { start: "name-images-added" } };
export const NameImageRefused: Story = { name: "name-image-refused", args: { start: "name-image-refused" } };
export const NameImageTooLarge: Story = { name: "name-image-too-large", args: { start: "name-image-too-large" } };
export const TelegramBotProfile: Story = { name: "telegram-bot-profile", args: { start: "telegram-bot-profile" } };
export const TelegramBotProfileInitials: Story = {
  name: "telegram-bot-profile-initials",
  args: { start: "telegram-bot-profile-initials" },
};
