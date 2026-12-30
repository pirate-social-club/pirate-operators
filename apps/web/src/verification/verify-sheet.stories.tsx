import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { VerifySheet } from "./verify-sheet.tsx";

const phone = { viewport: { value: "mobile1", isRotated: false } };

const meta = {
  title: "Shell/Parts/VerifySheet (planned)",
  tags: ["part"],
  component: VerifySheet,
  args: {
    qrSrc: "/storybook/sample-scan.svg",
    onChoose: fn(),
    onOpenApp: fn(),
    onBack: fn(),
    onCancel: fn(),
    onRetry: fn(),
    onClose: fn(),
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Proposed Paper Parts/Verification/VerifySheet, the one sheet for every human check. Display only: no check runs and nothing is sent, and the code is a sample. Today's server supports the palm check alone.",
      },
    },
  },
} satisfies Meta<typeof VerifySheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const StartComputer: Story = { name: "Start, computer", args: { device: "desktop", state: { step: "start" } } };
export const StartIPhone: Story = { name: "Start, iPhone", args: { device: "iphone", state: { step: "start" } }, globals: phone };
export const PalmComputer: Story = { name: "Palm, computer", args: { device: "desktop", state: { step: "scan", method: "palm" } } };
export const PalmIPhone: Story = { name: "Palm, iPhone", args: { device: "iphone", state: { step: "scan", method: "palm" } }, globals: phone };
export const PalmIPhoneWithCodeOption: Story = {
  name: "Palm, iPhone with second-phone code",
  args: { device: "iphone", state: { step: "scan", method: "palm" }, onGetApp: fn(), onShowCode: fn() },
  globals: phone,
  play: async ({ canvasElement }) => {
    const dialog = within(await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Scan your palm" }));
    await expect(dialog.getByRole("button", { name: "Scan with another phone" })).toBeVisible();
  },
};
export const PalmIPhoneShowingCode: Story = {
  name: "Palm, iPhone showing code",
  args: { device: "iphone", state: { step: "scan", method: "palm" }, showingCode: true, onShowCode: fn() },
  globals: phone,
  play: async ({ canvasElement }) => {
    const dialog = within(await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Scan your palm" }));
    await expect(dialog.getByRole("img", { name: "QR code for the Very.org app" })).toBeVisible();
  },
};
export const PalmIPhoneWithCodeOptionArabic: Story = {
  name: "Palm, iPhone with second-phone code, Arabic",
  args: { device: "iphone", state: { step: "scan", method: "palm" }, locale: "ar", onGetApp: fn(), onShowCode: fn() },
  globals: phone,
  play: async ({ canvasElement }) => {
    const dialog = within(await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "امسح راحة يدك" }));
    await expect(dialog.getByRole("button", { name: "امسح بهاتف آخر" })).toBeVisible();
  },
};
export const PalmAndroid: Story = { name: "Palm, Android", args: { device: "android", state: { step: "scan", method: "palm" } }, globals: phone };
export const PassportComputer: Story = { name: "Passport or ID, computer", args: { device: "desktop", state: { step: "scan", method: "id" } } };
export const PassportIPhone: Story = { name: "Passport or ID, iPhone", args: { device: "iphone", state: { step: "scan", method: "id" } }, globals: phone };
export const PassportAndroid: Story = { name: "Passport or ID, Android", args: { device: "android", state: { step: "scan", method: "id" } }, globals: phone };
export const WaitingForVery: Story = { name: "Waiting for Very.org", args: { device: "iphone", state: { step: "waiting", method: "palm" } }, globals: phone };
export const WaitingForZkPassport: Story = { name: "Waiting for ZKPassport, computer", args: { device: "desktop", state: { step: "waiting", method: "id" } } };
export const CouldNotCheck: Story = { name: "Couldn't check", args: { device: "iphone", state: { step: "unchecked" } }, globals: phone };
export const Expired: Story = { args: { device: "iphone", state: { step: "expired" } }, globals: phone };
export const PalmLinked: Story = { args: { device: "iphone", state: { step: "linked", method: "palm" } }, globals: phone };
export const IdLinked: Story = { name: "ID linked", args: { device: "iphone", state: { step: "linked", method: "id" } }, globals: phone };
export const ExpiredComputer: Story = { name: "Expired, computer", args: { device: "desktop", state: { step: "expired" } } };
export const Arabic: Story = { args: { device: "iphone", state: { step: "start" }, locale: "ar" }, globals: phone };
