import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import {
  AddDomainPage,
  ApprovalPage,
  ConnectDomainPage,
  NamePage,
  StorageLeftPage,
  StoragePage,
  type DnsRecordStatus,
} from "./setup-pages.tsx";
import { SpeechPage } from "./speech-pages.tsx";
import { PublishingWaitPage, StatusPage, WaitPage } from "./setup-states.tsx";
import { domain, publishRows, records, registerRows } from "./setup-story-fixtures.ts";

// One story per page of Paper's recovery row, in order.
const meta = {
  title: "Wizard/Screens/Setup problems",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};
const answered = (txt: DnsRecordStatus, a: DnsRecordStatus, value?: string) =>
  records.map((record, i) => ({ ...record, status: i ? a : txt, value: (!i && value) || record.value }));

export const NameEmpty: Story = {
  name: "name-empty",
  render: () => <NamePage error="empty" value="" />,
};
export const AddDomainInvalid: Story = {
  name: "add-domain-invalid",
  render: () => <AddDomainPage error="invalid" onBack={back} value="songs" />,
};
export const ConnectDomainNotFound: Story = {
  name: "connect-domain-not-found",
  render: () => <ConnectDomainPage domain={domain} onBack={back} records={answered("found", "not-found")} />,
};
export const ConnectDomainMismatch: Story = {
  name: "connect-domain-mismatch",
  render: () => <ConnectDomainPage domain={domain} onBack={back} records={answered("mismatch", "found")} />,
};
export const ConnectDomainCheckFailed: Story = {
  name: "connect-domain-check-failed",
  render: () => (
    <ConnectDomainPage domain={domain} checkFailed onBack={back} records={records} />
  ),
};
export const ConnectDomainValueChanged: Story = {
  name: "connect-domain-value-changed",
  render: () => (
    <ConnectDomainPage domain={domain} onBack={back} records={answered("changed", "found", "p3Wn8sTe5Jd1")} />
  ),
};
export const ConnectDomainPointsElsewhere: Story = {
  name: "connect-domain-points-elsewhere",
  render: () => (
    <ConnectDomainPage domain={domain} onBack={back} onContinue={() => {}} records={answered("found", "points-elsewhere")} />
  ),
};
export const KeyRejected: Story = {
  name: "key-rejected",
  render: () => <StoragePage error="rejected" onBack={back} value="FBK3X9M2QW7RT5LP" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByLabelText(/Filebase key/)).toHaveAccessibleDescription("That key didn’t work. Copy it again.");
    await expect(canvas.queryByText(/Create a bucket in/)).not.toBeInTheDocument();
  },
};
export const StorageOtherBucket: Story = {
  name: "storage-other-bucket",
  render: () => <StoragePage error="other-bucket" onBack={back} onOldStorageGone={() => {}} value="FBK3X9M2QW7RT5LP" />,
};
export const StorageFilesLeft: Story = {
  name: "storage-files-left",
  render: () => <StorageLeftPage files={["ipfs://bafybeig" + "a".repeat(51)]} onContinue={() => {}} />,
};
export const StorageNotChecked: Story = {
  name: "storage-not-checked",
  render: () => <StoragePage error="unreachable" onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
export const StorageSavedNotChecked: Story = {
  name: "storage-saved-not-checked",
  render: () => <StoragePage error="saved-unchecked" onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
export const SpeechKeyRejected: Story = {
  name: "speech-key-rejected",
  render: () => <SpeechPage error={{ declined: { reason: "invalid_key" } }} onBack={back} value="SPEECHFIXTURE016" />,
};
export const SpeechKeyMissingPermissions: Story = {
  name: "speech-key-missing-permissions",
  render: () => (
    <SpeechPage
      error={{ declined: { reason: "missing_permission", missing: ["speech_to_text", "forced_alignment"] } }}
      onBack={back}
      value=""
    />
  ),
};
export const SpeechKeyNoCredits: Story = {
  name: "speech-key-no-credits",
  render: () => <SpeechPage error={{ declined: { reason: "no_credits" } }} onBack={back} value="" />,
};
export const SpeechNotChecked: Story = {
  name: "speech-not-checked",
  render: () => <SpeechPage error="unreachable" onBack={back} value="SPEECHFIXTURE016" />,
};
export const SpeechSaveUnconfirmed: Story = {
  name: "speech-save-unconfirmed",
  render: () => <SpeechPage confirming error="unconfirmed" onBack={back} value="" />,
};
export const SpeechKeyRevoked: Story = {
  name: "speech-key-revoked",
  render: () => (
    <SpeechPage error={{ declined: { reason: "invalid_key" }, saved: true }} onCheckSaved={back} value="" />
  ),
};
export const SpeechSavedNotChecked: Story = {
  name: "speech-saved-not-checked",
  render: () => <SpeechPage checkFirst error="saved-unchecked" onBack={back} onCheckSaved={back} value="" />,
};
export const ApprovalNotFinished: Story = {
  name: "approval-not-finished",
  render: () => <ApprovalPage error="not-finished" kind="register" rows={registerRows} />,
};
export const ApprovalFailedOnChain: Story = {
  name: "approval-failed",
  render: () => <ApprovalPage error="failed" kind="activate" rows={registerRows} total={4} />,
};
export const PopupBlocked: Story = {
  name: "popup-blocked",
  render: () => <ApprovalPage error="popup-blocked" kind="register" rows={registerRows} />,
};
export const WrongWallet: Story = {
  name: "wrong-wallet",
  render: () => (
    <ApprovalPage
      error="wrong-wallet"
      kind="register"
      rows={[...registerRows, { label: "Wallet", value: "0xfa17…14b1" }]}
    />
  ),
};
export const PublishApprovalExpired: Story = {
  name: "publish-approval-expired",
  render: () => <ApprovalPage error="expired" kind="publish" rows={publishRows} />,
};
export const PublishingExpired: Story = {
  name: "publishing-expired", render: () => <StatusPage kind="publishing-expired" />,
};
export const PublishingUnavailable: Story = {
  name: "publishing-unavailable", render: () => <StatusPage kind="publishing-unavailable" />,
};
export const Stopped: Story = { name: "stopped", render: () => <StatusPage kind="stopped" /> };
export const ConnectionLost: Story = {
  name: "connection-lost",
  render: () => <StatusPage kind="connection-lost" />,
};
export const PublishingGapReconnecting: Story = {
  name: "publishing-gap-reconnecting",
  render: () => <PublishingWaitPage reconnecting />,
};
export const SessionEnded: Story = {
  name: "session-ended",
  render: () => <StatusPage kind="session-ended" />,
};
export const Resuming: Story = { name: "resuming", render: () => <WaitPage kind="resuming" /> };
export const CantContinue: Story = {
  name: "cant-continue",
  render: () => <StatusPage kind="cant-continue" />,
};
export const TransactionFailed: Story = {
  name: "transaction-failed",
  render: () => <StatusPage kind="transaction-failed" />,
};
