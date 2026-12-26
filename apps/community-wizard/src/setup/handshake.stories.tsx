import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  ConnectHandshakePage,
  HandshakePage,
  type HandshakeConnectRecord,
  type HandshakeRecord,
} from "./handshake-pages.tsx";

// The records of the Handshake name. Example values only.
const meta = {
  title: "Wizard/Screens/Handshake name",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const act = () => {};
const name = "club.example-name";
const longName = `${"harbor-lights-listening-club".repeat(2)}.${"harborlights".repeat(5)}`;
const recordsFor = (host: string): HandshakeRecord[] => [
  { type: "A", at: host, value: "203.0.113.10" },
  { type: "TLSA", at: `_443._tcp.${host}`, value: `3 1 1 ${"5e".repeat(32)}` },
];

// Example TLD records from the approved Paper boards (a1C3M, a1C27, a1CXA, a246F).
const tldRecords: readonly HandshakeConnectRecord[] = [
  { type: "TXT", value: "verify=8c4a…6ef2" },
  { type: "GLUE4", value: "ns1.boys. 192.0.2.1" },
  { type: "GLUE4", value: "ns2.boys. 192.0.2.2" },
  { type: "DS", value: "41712 13 2 5d21ba37…b41fdcc8" },
];
const tldMatched: readonly HandshakeConnectRecord[] = tldRecords.map((record) => ({
  ...record,
  status: "matched",
}));
const tldWrong: readonly HandshakeConnectRecord[] = [
  { ...tldRecords[0]!, status: "matched" },
  { ...tldRecords[1]!, status: "mismatch" },
  { ...tldRecords[2]!, status: "matched" },
  { ...tldRecords[3]!, status: "matched" },
  { type: "NS", value: "ns1.oldhost.net.", status: "remove" },
];

export const Records: Story = {
  name: "handshake-records",
  render: () => <HandshakePage onBack={act} records={recordsFor(name)} />,
};
export const RecordsLongName: Story = {
  name: "handshake-records-long-name",
  render: () => <HandshakePage onBack={act} records={recordsFor(longName)} />,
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

export const ConnectTld: Story = {
  name: "connect-handshake",
  render: () => (
    <ConnectHandshakePage
      kind="tld"
      name="boys"
      onBack={act}
      onCheck={act}
      records={tldRecords}
    />
  ),
};

export const ConnectTldConfirming: Story = {
  name: "handshake-confirming",
  render: () => (
    <ConnectHandshakePage
      kind="tld"
      name="boys"
      onBack={act}
      onCheck={act}
      onContinue={act}
      records={tldMatched}
    />
  ),
};

export const ConnectTldWrong: Story = {
  name: "handshake-record-mismatch",
  render: () => (
    <ConnectHandshakePage
      kind="tld"
      name="boys"
      onBack={act}
      onCheck={act}
      records={tldWrong}
    />
  ),
};

export const ConnectTldArabic: Story = {
  name: "connect-handshake-arabic",
  render: () => (
    <ConnectHandshakePage
      kind="tld"
      lang="ar"
      name="boys"
      onBack={act}
      onCheck={act}
      records={tldWrong}
    />
  ),
};

export const ConnectServerRecords: Story = {
  name: "connect-handshake-server-records",
  render: () => (
    <ConnectHandshakePage
      kind="hostname"
      name={name}
      onBack={act}
      onCheck={act}
      records={[
        { type: "A", at: name, value: "203.0.113.10", status: "matched" },
        { type: "TLSA", at: `_443._tcp.${name}`, value: `3 1 1 ${"5e".repeat(32)}`, status: "mismatch" },
        { type: "AAAA", at: name, value: "2001:db8::1", status: "remove" },
      ]}
    />
  ),
};

export const ConnectNotFound: Story = {
  name: "handshake-not-found",
  render: () => (
    <ConnectHandshakePage
      kind="hostname"
      name={name}
      onBack={act}
      onCheck={act}
      records={[
        { type: "A", at: name, value: "203.0.113.10", status: "not-found" },
        { type: "TLSA", at: `_443._tcp.${name}`, value: `3 1 1 ${"5e".repeat(32)}`, status: "not-found" },
      ]}
    />
  ),
};

export const ConnectUnconfirmed: Story = {
  name: "handshake-unconfirmed",
  render: () => (
    <ConnectHandshakePage
      kind="hostname"
      name={name}
      onBack={act}
      onCheck={act}
      records={[
        { type: "A", at: name, value: "203.0.113.10", status: "unconfirmed" },
        { type: "TLSA", at: `_443._tcp.${name}`, value: `3 1 1 ${"5e".repeat(32)}`, status: "unconfirmed" },
      ]}
      unconfirmed
    />
  ),
};

export const ConnectServerMatched: Story = {
  name: "handshake-server-matched",
  render: () => (
    <ConnectHandshakePage
      kind="hostname"
      name={name}
      onBack={act}
      onCheck={act}
      onContinue={act}
      records={[
        { type: "A", at: name, value: "203.0.113.10", status: "matched" },
        { type: "TLSA", at: `_443._tcp.${name}`, value: `3 1 1 ${"5e".repeat(32)}`, status: "matched" },
      ]}
    />
  ),
};

export const ConnectCheckFailed: Story = {
  name: "handshake-check-failed",
  render: () => (
    <ConnectHandshakePage
      checkFailed
      kind="tld"
      name="boys"
      onBack={act}
      onCheck={act}
      records={tldMatched}
    />
  ),
};
