import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { OptionalNames } from "./optional-names-model.ts";
import {
  EnsNamePage,
  HandshakeNamePage,
  HandshakePortsPage,
  NamesStatusPage,
  OptionalNamesPage,
  type NameRecord,
} from "./optional-names.tsx";

// Example values only. The installed Wizard does not open these pages yet.
const meta = {
  title: "Wizard/Screens/Optional names",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const domain = "music.example";
const back = () => {};
const hns = "listen.soundroom";
const ens = "soundroom.eth";
const hnsRecords: NameRecord[] = [
  { type: "A", at: hns, value: "192.0.2.24" },
  { type: "TLSA", at: `_443._tcp.${hns}`, value: `3 1 1 ${"5d21ba37c0de41ee".repeat(4)}` },
];
const ensRecords: NameRecord[] = [{ type: "Content", at: "IPNS", value: "ipns://k51…example" }];
const checkedEns: OptionalNames = { ens: { name: ens, stage: "checked" } };
const live: OptionalNames = { hns: { name: hns, stage: "connected" } };

export const Addresses: Story = {
  name: "01-addresses",
  render: () => <OptionalNamesPage domain={domain} names={{}} onBack={back} />,
};
export const Added: Story = {
  name: "01b-added",
  render: () => <OptionalNamesPage domain={domain} names={checkedEns} onBack={back} />,
};
export const Unfinished: Story = {
  name: "01c-unfinished",
  render: () => <OptionalNamesPage domain={domain} names={{ hns: { name: hns, stage: "draft" } }} onBack={back} />,
};
export const RecordsFound: Story = {
  name: "01d-records-found",
  render: () => (
    <OptionalNamesPage domain={domain} names={{ ...checkedEns, hns: { name: hns, stage: "checked" } }} onBack={back} />
  ),
};
export const Handshake: Story = {
  name: "02-handshake",
  render: () => <HandshakeNamePage domain={domain} name={hns} onBack={back} records={hnsRecords} />,
};
export const HandshakeWait: Story = {
  name: "02b-wait",
  render: () => (
    <HandshakeNamePage
      domain={domain}
      name={hns}
      onBack={back}
      records={[
        { ...hnsRecords[0], status: "Found" },
        { ...hnsRecords[1], status: "Not found yet" },
      ]}
      result="missing"
    />
  ),
};
export const HandshakeMismatch: Story = {
  name: "02b-mismatch",
  render: () => (
    <HandshakeNamePage
      domain={domain}
      name={hns}
      onBack={back}
      records={[
        { ...hnsRecords[0], status: "Found" },
        { ...hnsRecords[1], status: "Doesn’t match" },
      ]}
      result="mismatch"
    />
  ),
};
export const HandshakePorts: Story = {
  name: "02c-ports",
  render: () => <HandshakePortsPage onBack={back} />,
};
export const HandshakePortsClosed: Story = {
  name: "02c-ports-still-closed",
  render: () => <HandshakePortsPage onBack={back} stillClosed />,
};
export const Ens: Story = {
  name: "03a-ens-check",
  render: () => <EnsNamePage name={ens} onBack={back} records={ensRecords} />,
};
export const EnsElsewhere: Story = {
  name: "03a-ens-elsewhere",
  render: () => (
    <EnsNamePage
      name={ens}
      onBack={back}
      records={[{ ...ensRecords[0], status: "Doesn’t match" }]}
      result="mismatch"
    />
  ),
};
export const EnsCheckFailed: Story = {
  name: "03a-ens-check-failed",
  render: () => <EnsNamePage name={ens} onBack={back} records={ensRecords} result="failed" />,
};
export const EnsChecked: Story = {
  name: "03-ens-checked",
  render: () => <EnsNamePage checked name={ens} onBack={back} records={ensRecords} />,
};
export const Status: Story = {
  name: "04-status",
  render: () => <NamesStatusPage domain={domain} names={live} online />,
};
export const StatusOffline: Story = {
  name: "04-status-offline",
  render: () => <NamesStatusPage domain={domain} names={{ ...live, ...checkedEns }} online={false} />,
};
export const Publish: Story = {
  name: "05-publish",
  render: () => <NamesStatusPage domain={domain} names={{ ...live, ...checkedEns }} online />,
};
export const PublishFailed: Story = {
  name: "05-publish-failed",
  render: () => <NamesStatusPage domain={domain} names={{ ...live, ...checkedEns }} online publish="failed" />,
};
export const PublishUnconfirmed: Story = {
  name: "05-publish-unconfirmed",
  render: () => <NamesStatusPage domain={domain} names={{ ...live, ...checkedEns }} online publish="unconfirmed" />,
};
export const Published: Story = {
  name: "05-published",
  render: () => (
    <NamesStatusPage domain={domain} names={{ ...live, ens: { name: ens, stage: "published" } }} online />
  ),
};
