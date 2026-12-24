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
const first = { name, onBack: act, onPublish: act, onCheckPublish: act, onConnectStorage: act, onRefresh: act };
const published = { name, content, onBack: act, onCheck: act, onConnectStorage: act, onRefresh: act };

export const LiveEns: Story = {
  name: "live-ens",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <EnsRow name={name} onOpen={act} />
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
  render: () => <EnsPage {...first} publish={{ state: "failed", code: "ens_mirror_ipns_key_custody_conflict" }} />,
};
export const StorageMissing: Story = {
  name: "ens-storage-missing",
  render: () => <EnsPage {...first} blocked="storage-missing" />,
};
export const NameLimit: Story = {
  name: "ens-name-limit",
  render: () => <EnsPage {...first} publish={{ state: "failed", code: "ens_mirror_ipns_quota_exceeded" }} />,
};
export const SetContent: Story = { name: "ens-set-content", render: () => <EnsPage {...published} /> };
export const Waiting: Story = {
  name: "ens-waiting",
  render: () => <EnsPage {...published} check="missing" waiting />,
};
export const NotFoundYet: Story = {
  name: "ens-not-found-yet",
  render: () => <EnsPage {...published} check="missing" />,
};
export const NeedsUpdate: Story = {
  name: "ens-needs-update",
  render: () => <EnsPage {...first} blocked="update-pending" />,
};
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
  render: () => <EnsPage {...published} onPublish={act} />,
};
export const PublishUpdate: Story = {
  name: "ens-publish-update",
  render: () => <EnsPage {...published} check="found" onPublish={act} />,
};
export const RenewalFails: Story = {
  name: "ens-renewal-fails",
  render: () => (
    <EnsPage
      {...published}
      check="found"
      onPublish={act}
      renewal="This name wasn’t renewed for two days."
    />
  ),
};
export const LiveEnsConnected: Story = {
  name: "live-ens-connected",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <EnsRow check="found" content={content} name={name} onOpen={act} />
    </StatusPage>
  ),
};
export const LiveEnsAttention: Story = {
  name: "live-ens-attention",
  render: () => (
    <StatusPage domain={domain} kind="live">
      <EnsRow attention content={content} name={name} onOpen={act} />
    </StatusPage>
  ),
};
