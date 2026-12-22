import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { OptionalNames } from "./optional-names-model.ts";
import {
  EnsRecordPage,
  HandshakePortsPage,
  HandshakeRecordsPage,
  NamesStatusPage,
  OptionalNamePage,
  OptionalNamesPage,
  type NameRecord,
} from "./optional-names.tsx";

// Example values only. Setup pages take names; the rest opens from Status.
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
const added: OptionalNames = { hns: { name: hns, stage: "added" }, ens: { name: ens, stage: "added" } };
const live: OptionalNames = { ...added, hns: { name: hns, stage: "connected" } };
const status = { domain, online: true, onCheckPublish: back, onPublish: back };

export const Addresses: Story = {
  name: "01-addresses",
  render: () => <OptionalNamesPage domain={domain} names={{}} onBack={back} />,
};
export const Added: Story = {
  name: "01b-added",
  render: () => <OptionalNamesPage domain={domain} names={added} onBack={back} />,
};
export const Handshake: Story = {
  name: "02-handshake",
  render: () => <OptionalNamePage kind="hns" name={hns} onBack={back} />,
};
export const HandshakeInvalid: Story = {
  name: "02-handshake-invalid",
  render: () => <OptionalNamePage error="invalid" kind="hns" name="soundroom" onBack={back} />,
};
export const Ens: Story = {
  name: "03-ens",
  render: () => <OptionalNamePage kind="ens" name={ens} onBack={back} />,
};
export const EnsEdit: Story = {
  name: "03-ens-edit",
  render: () => <OptionalNamePage error="failed" kind="ens" name={ens} onBack={back} onRemove={back} />,
};
export const StatusOffline: Story = {
  name: "04-status-offline",
  render: () => <NamesStatusPage {...status} names={added} online={false} />,
};
export const Status: Story = {
  name: "04-status",
  render: () => <NamesStatusPage {...status} names={{ hns: live.hns }} />,
};
export const StatusFinish: Story = {
  name: "04-status-finish",
  render: () => <NamesStatusPage domain={domain} names={added} online />,
};
export const StatusEditName: Story = {
  name: "04-status-edit-name",
  render: () => <OptionalNamePage kind="hns" name={hns} onBack={back} onRemove={back} status />,
};
export const Ports: Story = {
  name: "04b-ports",
  render: () => <HandshakePortsPage onBack={back} />,
};
export const PortsClosed: Story = {
  name: "04b-ports-still-closed",
  render: () => <HandshakePortsPage onBack={back} stillClosed />,
};
export const Records: Story = {
  name: "04c-records",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} onCheck={back} records={hnsRecords} />,
};
export const RecordsWait: Story = {
  name: "04c-records-wait",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} onCheck={back} records={[{ ...hnsRecords[0], status: "Found" }, { ...hnsRecords[1], status: "Not found yet" }]} result="missing" />,
};
export const RecordsMismatch: Story = {
  name: "04c-records-mismatch",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} onCheck={back} records={[{ ...hnsRecords[0], status: "Found" }, { ...hnsRecords[1], status: "Doesn’t match" }]} result="mismatch" />,
};
export const RecordsUnproven: Story = {
  name: "04c-records-unproven",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} onCheck={back} records={[{ ...hnsRecords[0], status: "Found" }, { ...hnsRecords[1], status: "Found" }]} result="unproven" />,
};
export const RecordsChecking: Story = {
  name: "04c-records-checking",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} onCheck={back} checking records={hnsRecords} result="failed" />,
};
export const RecordsUnavailable: Story = {
  name: "04c-records-unavailable",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} result="unavailable" />,
};
export const RecordsUnchecked: Story = {
  name: "04c-records-cannot-check",
  render: () => <HandshakeRecordsPage name={hns} onBack={back} records={hnsRecords} result="unavailable" />,
};
export const Publish: Story = {
  name: "05-publish",
  render: () => <NamesStatusPage {...status} names={live} />,
};
export const PublishFailed: Story = {
  name: "05-publish-failed",
  render: () => <NamesStatusPage {...status} names={live} publish={{ state: "failed", code: "ens_mirror_publish_unavailable" }} />,
};
export const PublishConflict: Story = {
  name: "05-publish-key-conflict",
  render: () => <NamesStatusPage {...status} names={live} publish={{ state: "failed", code: "ens_mirror_ipns_key_custody_conflict" }} />,
};
export const PublishUnconfirmed: Story = {
  name: "05-publish-unconfirmed",
  render: () => <NamesStatusPage {...status} names={live} publish={{ state: "unconfirmed" }} />,
};
export const PublishChecking: Story = {
  name: "05-publish-checking",
  render: () => <NamesStatusPage {...status} names={live} publish={{ state: "checking" }} />,
};
export const Published: Story = {
  name: "05b-published",
  render: () => <NamesStatusPage {...status} names={{ ...live, ens: { name: ens, stage: "published" } }} />,
};
export const EnsBeforePublish: Story = {
  name: "05c-ens-before-publish",
  render: () => <EnsRecordPage name={ens} onBack={back} records={ensRecords} />,
};
export const EnsCheck: Story = {
  name: "05c-ens-check",
  render: () => <EnsRecordPage name={ens} onBack={back} onCheck={back} records={ensRecords} />,
};
export const EnsElsewhere: Story = {
  name: "05c-ens-elsewhere",
  render: () => <EnsRecordPage name={ens} onBack={back} onCheck={back} records={ensRecords} result="mismatch" />,
};
export const EnsUnavailable: Story = {
  name: "05c-ens-unavailable",
  render: () => <EnsRecordPage name={ens} onBack={back} result="unavailable" />,
};
