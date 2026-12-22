import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { EnsPage, EnsRow } from "./ens-pages.tsx";
import { StatusPage } from "./setup-states.tsx";
import { domain } from "./setup-story-fixtures.ts";

// The ENS name on online Status. The name and the value are invented.
const meta = {
  title: "Wizard/Screens/ENS name",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const act = () => {};
const name = "example-club-name.eth";
const content = `ipns://k51${"example".repeat(8)}`;
const day = 86_400;
const first = { name, onBack: act, onPublish: act, onCheckPublish: act };
const published = { name, content, onBack: act, onCheck: act };

export const LiveEns: Story = {
  name: "live-ens",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <EnsRow name={name} onOpen={act} />
    </StatusPage>
  ),
};
export const LiveEnsLongName: Story = {
  name: "live-ens-long-name",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <EnsRow name="harbor-lights-listening-club-of-the-old-town.eth" onOpen={act} />
    </StatusPage>
  ),
};
export const LiveEnsNewVersion: Story = {
  name: "live-ens-new-version",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <EnsRow name={name} content={content} check="found" newVersion onOpen={act} validForSeconds={6.5 * day} />
    </StatusPage>
  ),
};
export const Publish: Story = { name: "ens-publish", render: () => <EnsPage {...first} /> };
export const Publishing: Story = {
  name: "ens-publishing",
  render: () => <EnsPage {...first} publish={{ state: "publishing" }} />,
};
export const PublishFailed: Story = {
  name: "ens-publish-failed",
  render: () => <EnsPage {...first} publish={{ state: "failed", code: "ens_mirror_publish_unavailable" }} />,
};
export const Unconfirmed: Story = {
  name: "ens-unconfirmed",
  render: () => <EnsPage {...first} publish={{ state: "unconfirmed" }} />,
};
export const DifferentKey: Story = {
  name: "ens-different-key",
  render: () => <EnsPage {...first} blocked="key-mismatch" />,
};
export const StorageMissing: Story = {
  name: "ens-storage-missing",
  render: () => <EnsPage {...first} blocked="storage-missing" onConnectStorage={act} />,
};
export const StorageRefused: Story = {
  name: "ens-storage-refused",
  render: () => (
    <EnsPage
      {...first}
      onConnectStorage={act}
      publish={{ state: "failed", code: "ens_mirror_storage_auth_failed" }}
    />
  ),
};
export const NameLimit: Story = {
  name: "ens-name-limit",
  render: () => <EnsPage {...first} blocked="name-limit" />,
};
export const SetContent: Story = { name: "ens-set-content", render: () => <EnsPage {...published} /> };
export const PointsElsewhere: Story = {
  name: "ens-points-elsewhere",
  render: () => <EnsPage {...published} check="elsewhere" />,
};
export const Connected: Story = {
  name: "ens-connected",
  render: () => <EnsPage {...published} check="found" />,
};
export const PublishUpdateBeforeCheck: Story = {
  name: "ens-publish-update-before-check",
  render: () => <EnsPage {...published} check="missing" onPublish={act} />,
};
export const PublishUpdate: Story = {
  name: "ens-publish-update",
  render: () => <EnsPage {...published} check="found" onPublish={act} />,
};
export const NewVersion: Story = {
  name: "ens-new-version",
  render: () => <EnsPage {...published} check="missing" newVersion onPublish={act} validForSeconds={6.5 * day} />,
};
export const Expiring: Story = {
  name: "ens-expiring",
  render: () => <EnsPage {...published} check="found" validForSeconds={2.5 * day} />,
};
export const Expired: Story = {
  name: "ens-expired",
  render: () => <EnsPage {...published} validForSeconds={0} />,
};
