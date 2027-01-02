import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { AddToHomeScreenSheet, NotificationsOffSheet } from "./install-sheets.tsx";

const phone = { viewport: { value: "mobile1", isRotated: false } };

const meta = {
  title: "Shell/Parts/AddToHomeScreen (planned)",
  tags: ["part", "planned"],
  component: AddToHomeScreenSheet,
  args: { onClose: fn() },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed Paper Parts/Shell/AddToHomeScreen. Display only: nothing is installed and no permission is asked. Android and computers use the browser's own install prompt.",
      },
    },
  },
} satisfies Meta<typeof AddToHomeScreenSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IPhoneSteps: Story = { name: "iPhone steps", globals: phone };
export const NotificationsOffPhone: Story = {
  name: "Notifications are off, phone",
  render: (args) => <NotificationsOffSheet device="phone" onClose={args.onClose} />,
  globals: phone,
};
export const NotificationsOffComputer: Story = {
  name: "Notifications are off, computer",
  render: (args) => <NotificationsOffSheet device="desktop" onClose={args.onClose} />,
};
