import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { HandshakePage, HandshakeRow, type HandshakeRecord } from "./handshake-pages.tsx";
import { StatusPage } from "./setup-states.tsx";
import { domain } from "./setup-story-fixtures.ts";
import { TelegramRow } from "./telegram-pages.tsx";

// The Handshake name on online Status. Example values only.
const meta = {
  title: "Wizard/Screens/Handshake name",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};
const name = "club.example-name";
const longName = `${"harbor-lights-listening-club".repeat(2)}.${"harborlights".repeat(5)}`;
const recordsFor = (host: string): HandshakeRecord[] => [
  { type: "A", at: host, value: "203.0.113.10" },
  { type: "TLSA", at: `_443._tcp.${host}`, value: `3 1 1 ${"5e".repeat(32)}` },
];

export const LiveHandshakeRunning: Story = {
  name: "live-handshake-running",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <TelegramRow />
      <HandshakeRow name={name} onOpen={back} redirectRunning />
    </StatusPage>
  ),
};
export const LiveHandshakeNotRunning: Story = {
  name: "live-handshake-not-running",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <HandshakeRow name={name} onOpen={back} redirectRunning={false} />
    </StatusPage>
  ),
};
export const Records: Story = {
  name: "handshake-records",
  render: () => <HandshakePage name={name} onBack={back} records={recordsFor(name)} redirectRunning />,
};
export const RecordsLongName: Story = {
  name: "handshake-records-long-name",
  render: () => <HandshakePage name={longName} onBack={back} records={recordsFor(longName)} />,
  // Two lines at first, the whole name on tap, and closed again for the layout check.
  play: async ({ canvasElement }) => {
    for (const { at } of recordsFor(longName)) {
      const row = within(canvasElement).getByRole("button", { name: at });
      const text = row.firstElementChild!;
      const lines = () => Math.round(text.getBoundingClientRect().height / 22);
      await expect(row).toHaveAttribute("aria-expanded", "false");
      await expect(lines()).toBeLessThanOrEqual(2);
      await userEvent.click(row);
      await expect(row).toHaveAttribute("aria-expanded", "true");
      await expect(text.scrollHeight).toBeLessThanOrEqual(text.clientHeight + 1);
      await userEvent.click(row);
      await expect(row).toHaveAttribute("aria-expanded", "false");
    }
  },
};
