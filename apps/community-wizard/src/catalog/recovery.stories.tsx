import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { CommunityPreview } from "./community-preview.tsx";

const meta = {
  id: "wizard-screens-community-preview-recovery",
  title: "Wizard/Screens/Community preview (prototype)/Recovery",
  tags: ["screen"],
  component: CommunityPreview,
} satisfies Meta<typeof CommunityPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NameEmpty: Story = { name: "name-empty", args: { start: "name-empty" } };
export const AddDomainInvalid: Story = { name: "add-domain-invalid", args: { start: "add-domain-invalid" } };
export const ConnectDomainNotFound: Story = {
  name: "connect-domain-not-found",
  args: { start: "connect-domain-not-found" },
};
export const ConnectDomainMismatch: Story = {
  name: "connect-domain-mismatch",
  args: { start: "connect-domain-mismatch" },
};
export const ConnectDomainCheckFailed: Story = {
  name: "connect-domain-check-failed",
  args: { start: "connect-domain-check-failed" },
};
export const ConnectDomainValueChanged: Story = {
  name: "connect-domain-value-changed",
  args: { start: "connect-domain-value-changed" },
};
export const ConnectDomainPointsElsewhere: Story = {
  name: "connect-domain-points-elsewhere",
  args: { start: "connect-domain-points-elsewhere" },
};
export const HandshakeRecordMismatch: Story = {
  name: "handshake-record-mismatch",
  args: { start: "handshake-record-mismatch" },
};
export const EthNotRegistered: Story = { name: "eth-not-registered", args: { start: "eth-not-registered" } };
export const EthNotFound: Story = { name: "eth-not-found", args: { start: "eth-not-found" } };
export const EthPointsElsewhere: Story = {
  name: "eth-points-elsewhere",
  args: { start: "eth-points-elsewhere" },
};
export const UsernamesProofMismatch: Story = {
  name: "usernames-proof-mismatch",
  args: { start: "usernames-proof-mismatch" },
};
export const InvalidLengthPrice: Story = {
  name: "invalid-length-price",
  args: { start: "invalid-length-price" },
};
export const KeyRejected: Story = { name: "key-rejected", args: { start: "key-rejected" } };
export const StorageNotChecked: Story = {
  name: "storage-not-checked",
  args: { start: "storage-not-checked" },
};
export const StorageSavedNotChecked: Story = {
  name: "storage-saved-not-checked",
  args: { start: "storage-saved-not-checked" },
};
export const SpeechKeyRejected: Story = {
  name: "speech-key-rejected",
  args: { start: "speech-key-rejected" },
};
export const SpeechKeyMissingPermissions: Story = {
  name: "speech-key-missing-permissions",
  args: { start: "speech-key-missing-permissions" },
};
export const SpeechKeyNoCredits: Story = {
  name: "speech-key-no-credits",
  args: { start: "speech-key-no-credits" },
};
export const SpeechNotChecked: Story = { name: "speech-not-checked", args: { start: "speech-not-checked" } };
export const SpeechSaveUnconfirmed: Story = {
  name: "speech-save-unconfirmed",
  args: { start: "speech-save-unconfirmed" },
};
export const SpeechKeyRevoked: Story = { name: "speech-key-revoked", args: { start: "speech-key-revoked" } };
export const SpeechSavedNotChecked: Story = {
  name: "speech-saved-not-checked",
  args: { start: "speech-saved-not-checked" },
};
export const TelegramTokenRejected: Story = {
  name: "telegram-token-rejected",
  args: { start: "telegram-token-rejected" },
};
export const TelegramNotReached: Story = {
  name: "telegram-not-reached",
  args: { start: "telegram-not-reached" },
};
export const TelegramSaveUnconfirmed: Story = {
  name: "telegram-save-unconfirmed",
  args: { start: "telegram-save-unconfirmed" },
};
export const ApprovalNotFinished: Story = {
  name: "approval-not-finished",
  args: { start: "approval-not-finished" },
};
export const PopupBlocked: Story = { name: "popup-blocked", args: { start: "popup-blocked" } };
export const WrongWallet: Story = { name: "wrong-wallet", args: { start: "wrong-wallet" } };
export const PublishApprovalExpired: Story = {
  name: "publish-approval-expired",
  args: { start: "publish-approval-expired" },
};
export const Stopped: Story = { name: "stopped", args: { start: "stopped" } };
export const CodeWrong: Story = { name: "code-wrong", args: { start: "code-wrong" } };
export const CodeLocked: Story = { name: "code-locked", args: { start: "code-locked" } };
export const CodeExpired: Story = { name: "code-expired", args: { start: "code-expired" } };
export const ConnectionLost: Story = { name: "connection-lost", args: { start: "connection-lost" } };
export const SessionEnded: Story = { name: "session-ended", args: { start: "session-ended" } };
export const Resuming: Story = { name: "resuming", args: { start: "resuming" } };
export const CantContinue: Story = { name: "cant-continue", args: { start: "cant-continue" } };
export const TransactionFailed: Story = { name: "transaction-failed", args: { start: "transaction-failed" } };
