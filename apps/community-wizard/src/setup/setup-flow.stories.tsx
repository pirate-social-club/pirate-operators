import type { Meta, StoryObj } from "storybook-solidjs-vite";
import {
  AddDomainPage,
  AddressesPage,
  ApprovalPage,
  CodePage,
  ConnectDomainPage,
  ConnectWalletPage,
  NamePage,
  SpeechKeySection,
  StoragePage,
} from "./setup-pages.tsx";
import { StatusPage, WaitPage } from "./setup-states.tsx";
import { domain, installRows, publishRows, records, registerRows } from "./setup-story-fixtures.ts";

// One story per page of Paper's flow row, in order.
const meta = {
  title: "Wizard/Setup/Flow",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};

export const Code: Story = { name: "code", render: () => <CodePage value="8492 3104" /> };
export const Name: Story = { name: "name", render: () => <NamePage value="Harbor Lights" /> };
export const Addresses: Story = { name: "addresses", render: () => <AddressesPage /> };
export const AddDomain: Story = {
  name: "add-domain",
  render: () => <AddDomainPage onBack={back} value={domain} />,
};
export const ConnectDomain: Story = {
  name: "connect-domain",
  render: () => <ConnectDomainPage domain={domain} onBack={back} records={records} />,
};
export const AddressesDomainAdded: Story = {
  name: "addresses-domain-added",
  render: () => <AddressesPage domain={domain} />,
};
export const Storage: Story = {
  name: "storage",
  render: () => <StoragePage onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
/** Where the host has a speech key vault, the installed storage step adds
 * the optional ElevenLabs key below storage (web2-speech.tsx renders this
 * same section). */
export const StorageWithSpeechKey: Story = {
  name: "storage-with-speech-key",
  render: () => (
    <StoragePage onBack={back} value="FBK3X9M2QW7RT5LP">
      <SpeechKeySection state="entry" value="" />
    </StoragePage>
  ),
};
export const ConnectWallet: Story = {
  name: "connect-wallet",
  render: () => <ConnectWalletPage onBack={back} />,
};
export const WalletWindow: Story = {
  name: "moss-window",
  render: () => <ConnectWalletPage connecting onBack={back} />,
};
export const Register: Story = {
  name: "register",
  render: () => <ApprovalPage kind="register" rows={registerRows} />,
};
export const InstallPreparing: Story = {
  name: "install-preparing",
  render: () => <WaitPage kind="preparing" />,
};
export const InstallApprove: Story = {
  name: "install-approve",
  render: () => <ApprovalPage kind="install" rows={installRows} />,
};
export const Installing: Story = {
  name: "installing",
  render: () => <WaitPage domain={domain} kind="installing" />,
};
export const Registering: Story = {
  name: "registering",
  render: () => <WaitPage domain={domain} kind="registering" />,
};
export const PublishApprove: Story = {
  name: "publish-approve",
  render: () => <ApprovalPage kind="publish" rows={publishRows} />,
};
export const Activating: Story = {
  name: "activating",
  render: () => <WaitPage domain={domain} kind="activating" />,
};
export const Live: Story = { name: "live", render: () => <StatusPage domain={domain} kind="live" /> };
