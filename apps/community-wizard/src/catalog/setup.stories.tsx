import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { CommunityPreview } from "./community-preview.tsx";

const meta = {
  id: "wizard-screens-community-preview-setup",
  title: "Wizard/Screens/Community preview (prototype)/Setup",
  tags: ["screen"],
  component: CommunityPreview,
} satisfies Meta<typeof CommunityPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Code: Story = { name: "code", args: { start: "code" } };
export const Name: Story = { name: "name", args: { start: "name" } };
export const Storage: Story = { name: "storage", args: { start: "storage" } };
export const Domains: Story = { name: "domains", args: { start: "domains" } };
export const HandshakeHome: Story = { name: "handshake-home", args: { start: "handshake-home" } };
export const VerifyHome: Story = { name: "verify-home", args: { start: "verify-home" } };
export const ConnectHome: Story = { name: "connect-home", args: { start: "connect-home" } };
export const ConfirmHome: Story = { name: "confirm-home", args: { start: "confirm-home" } };
export const AddDomain: Story = { name: "add-domain", args: { start: "add-domain" } };
export const ConnectDomain: Story = { name: "connect-domain", args: { start: "connect-domain" } };
export const EthAdd: Story = { name: "eth-add", args: { start: "eth-add" } };
export const EthConnect: Story = { name: "eth-connect", args: { start: "eth-connect" } };
export const EthConfirming: Story = { name: "eth-confirming", args: { start: "eth-confirming" } };
export const DomainsAdded: Story = { name: "domains-added", args: { start: "domains-added" } };
export const Usernames: Story = { name: "usernames", args: { start: "usernames" } };
export const VerifyUsernames: Story = { name: "verify-usernames", args: { start: "verify-usernames" } };
export const UsernamePricing: Story = { name: "username-pricing", args: { start: "username-pricing" } };
export const Speech: Story = { name: "speech", args: { start: "speech" } };
export const Telegram: Story = { name: "telegram", args: { start: "telegram" } };
export const ConnectWallet: Story = { name: "connect-wallet", args: { start: "connect-wallet" } };
export const Register: Story = { name: "register", args: { start: "register" } };
export const InstallPreparing: Story = { name: "install-preparing", args: { start: "install-preparing" } };
export const InstallApprove: Story = { name: "install-approve", args: { start: "install-approve" } };
export const Installing: Story = { name: "installing", args: { start: "installing" } };
export const Registering: Story = { name: "registering", args: { start: "registering" } };
export const PublishApprove: Story = { name: "publish-approve", args: { start: "publish-approve" } };
export const ActivateApprove: Story = { name: "activate-approve", args: { start: "activate-approve" } };
export const Activating: Story = { name: "activating", args: { start: "activating" } };
export const Live: Story = { name: "live", args: { start: "live" } };
