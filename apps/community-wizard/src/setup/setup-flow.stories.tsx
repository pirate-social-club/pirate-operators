import type { Meta, StoryObj } from "storybook-solidjs-vite";
import {
  AddDomainPage,
  AddressesPage,
  ApprovalPage,
  CodePage,
  ConnectDomainPage,
  ConnectWalletPage,
  NamePage,
  StoragePage,
} from "./setup-pages.tsx";
import { StatusPage, WaitPage } from "./setup-states.tsx";
import { apex, domain, installRows, publishRows, records, registerRows } from "./setup-story-fixtures.ts";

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
  render: () => <ConnectDomainPage apex={apex} domain={domain} onBack={back} records={records} />,
};
export const AddressesDomainAdded: Story = {
  name: "addresses-domain-added",
  render: () => <AddressesPage domain={domain} />,
};
export const Storage: Story = {
  name: "storage",
  render: () => <StoragePage onBack={back} value="FBK3X9M2QW7RT5LP" />,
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
  render: () => <ApprovalPage kind="register" onBack={back} rows={registerRows} />,
};
export const InstallPreparing: Story = {
  name: "install-preparing",
  render: () => <WaitPage kind="preparing" />,
};
export const InstallApprove: Story = {
  name: "install-approve",
  render: () => <ApprovalPage kind="install" onBack={back} rows={installRows} />,
};
export const Installing: Story = {
  name: "installing",
  render: () => <WaitPage current={2} domain={domain} elapsed="1:42" kind="installing" />,
};
export const Registering: Story = {
  name: "registering",
  render: () => <WaitPage current={2} domain={domain} elapsed="3:10" kind="registering" />,
};
export const PublishApprove: Story = {
  name: "publish-approve",
  render: () => <ApprovalPage kind="publish" onBack={back} rows={publishRows} />,
};
export const Activating: Story = {
  name: "activating",
  render: () => <WaitPage current={1} domain={domain} elapsed="0:48" kind="activating" />,
};
export const Live: Story = { name: "live", render: () => <StatusPage domain={domain} kind="live" /> };
