import type { Meta, StoryObj } from "storybook-solidjs-vite";
import {
  AddDomainPage,
  ApprovalPage,
  CodePage,
  ConnectDomainPage,
  NamePage,
  SpeechKeySection,
  StoragePage,
} from "./setup-pages.tsx";
import { StatusPage, WaitPage } from "./setup-states.tsx";
import { domain, publishRows, records, registerRows } from "./setup-story-fixtures.ts";

// One story per page of Paper's recovery row, in order.
const meta = {
  title: "Wizard/Setup/Recovery",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};
const withError = (index: number, error: NonNullable<(typeof records)[number]["error"]>, value?: string) =>
  records.map((record, i) => (i === index ? { ...record, error, value: value ?? record.value } : record));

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
  render: () => <ConnectDomainPage domain={domain} notice="not-found" onBack={back} records={records} />,
};
export const ConnectDomainMismatch: Story = {
  name: "connect-domain-mismatch",
  render: () => <ConnectDomainPage domain={domain} onBack={back} records={withError(0, "mismatch")} />,
};
export const ConnectDomainCheckFailed: Story = {
  name: "connect-domain-check-failed",
  render: () => (
    <ConnectDomainPage domain={domain} notice="check-failed" onBack={back} records={records} />
  ),
};
export const ConnectDomainValueChanged: Story = {
  name: "connect-domain-value-changed",
  render: () => (
    <ConnectDomainPage domain={domain} onBack={back} records={withError(0, "changed", "p3Wn8sTe5Jd1")} />
  ),
};
export const ConnectDomainPointsElsewhere: Story = {
  name: "connect-domain-points-elsewhere",
  render: () => (
    <ConnectDomainPage domain={domain} onBack={back} records={withError(1, "points-elsewhere")} />
  ),
};
export const KeyRejected: Story = {
  name: "key-rejected",
  render: () => <StoragePage error="rejected" onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
export const StorageNotChecked: Story = {
  name: "storage-not-checked",
  render: () => <StoragePage error="unreachable" onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
export const StorageSavedNotChecked: Story = {
  name: "storage-saved-not-checked",
  render: () => <StoragePage error="saved-unchecked" onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
export const SpeechKeyDeclined: Story = {
  name: "speech-key-declined",
  render: () => (
    <StoragePage onBack={back} value="">
      <SpeechKeySection error="declined" state="entry" value="sk_3f9a7c2e1b8d4a6f0e5c" />
    </StoragePage>
  ),
};
export const SpeechSaveInterrupted: Story = {
  name: "speech-save-interrupted",
  render: () => (
    <StoragePage onBack={back} value="">
      <SpeechKeySection error="unreachable" state="interrupted" value="" />
    </StoragePage>
  ),
};
export const SpeechKeySaved: Story = {
  name: "speech-key-saved",
  render: () => (
    <StoragePage onBack={back} value="">
      <SpeechKeySection state="saved" value="" />
    </StoragePage>
  ),
};
export const ApprovalNotFinished: Story = {
  name: "approval-not-finished",
  render: () => <ApprovalPage error="not-finished" kind="register" rows={registerRows} />,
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
export const Stopped: Story = { name: "stopped", render: () => <StatusPage kind="stopped" /> };
export const CodeWrong: Story = {
  name: "code-wrong",
  render: () => <CodePage error="wrong" value="8492 3104" />,
};
export const CodeLocked: Story = {
  name: "code-locked",
  render: () => <CodePage error="locked" value="8492 3104" />,
};
export const CodeExpired: Story = {
  name: "code-expired",
  render: () => <CodePage error="expired" value="8492 3104" />,
};
export const ConnectionLost: Story = {
  name: "connection-lost",
  render: () => <StatusPage kind="connection-lost" />,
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
