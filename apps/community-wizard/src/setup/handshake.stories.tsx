import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { HandshakePage, type HandshakeRecord } from "./handshake-pages.tsx";

// The records of the Handshake name. Example values only.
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

export const Records: Story = {
  name: "handshake-records",
  render: () => <HandshakePage onBack={back} records={recordsFor(name)} />,
};
export const RecordsLongName: Story = {
  name: "handshake-records-long-name",
  render: () => <HandshakePage onBack={back} records={recordsFor(longName)} />,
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
