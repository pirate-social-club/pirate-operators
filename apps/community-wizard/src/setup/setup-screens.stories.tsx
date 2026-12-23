import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import {
  AddDomainPage,
  AddressesPage,
  ApprovalPage,
  ConnectDomainPage,
  ConnectWalletPage,
  NamePage,
  StoragePage,
} from "./setup-pages.tsx";
import { SpeechPage } from "./speech-pages.tsx";
import { PublishingGapPage, StatusPage, WaitPage } from "./setup-states.tsx";
import { domain, installRows, publishRows, records, registerRows } from "./setup-story-fixtures.ts";

// Setup with activity activation enabled. All four approvals belong to the same installation.
const meta = {
  title: "Wizard/Screens/Installed Web2",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};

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
export const AddressesHandshakeName: Story = {
  name: "addresses-handshake-name",
  render: () => <AddressesPage domain={domain} handshakeName="club.example-name" />,
};
export const AddressesNoHandshakeName: Story = {
  name: "addresses-no-handshake-name",
  render: () => <AddressesPage domain={domain} handshakeName={null} />,
};
export const Storage: Story = {
  name: "storage",
  render: () => <StoragePage onBack={back} value="FBK3X9M2QW7RT5LP" />,
};
export const Speech: Story = {
  name: "speech",
  render: () => <SpeechPage onBack={back} value="SPEECHFIXTURE016" />,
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
  render: () => <ApprovalPage total={4} kind="register" rows={registerRows} />,
};
export const InstallPreparing: Story = {
  name: "install-preparing",
  render: () => <WaitPage kind="preparing" />,
};
export const InstallApprove: Story = {
  name: "install-approve",
  render: () => <ApprovalPage total={4} kind="install" rows={installRows} />,
};
export const Installing: Story = {
  name: "installing",
  render: () => <WaitPage kind="installing" />,
};
export const ApprovalRenewal: Story = {
  name: "approval-renewal",
  render: () => (
    <WaitPage kind="approval-renewal" line="Leave this page open. Setup continues by itself at 2:30 PM." />
  ),
};
export const RegistrationClosed: Story = {
  name: "registration-closed",
  render: () => <WaitPage kind="registration-closed" />,
};
export const RegistrationOutdated: Story = {
  name: "registration-outdated",
  render: () => <WaitPage kind="registration-outdated" />,
};
export const Registering: Story = {
  name: "registering",
  render: () => <WaitPage kind="registering" />,
};
export const PublishingGap: Story = {
  name: "publishing-gap",
  render: () => <PublishingGapPage />,
};
export const PublishApprove: Story = {
  name: "publish-approve",
  render: () => <ApprovalPage total={4} kind="publish" rows={publishRows} />,
};
export const ActivateApprove: Story = {
  name: "activate-approve",
  render: () => <ApprovalPage total={4} kind="activate" rows={registerRows} selectedFeatures={{ live: false, rewards: false }} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "Turn on Study, Karaoke, and Dance" })).toBeVisible();
    await expect(canvas.getByText("Lets this server save Study, Karaoke and Dance results.")).toBeVisible();
    await expect(canvas.queryByText("Not covered by this approval")).toBeNull();
    await expect(canvas.queryByText(/\b(Live|Rewards)\b/)).toBeNull();
  },
};

function activationWithFeatures(live: boolean, rewards: boolean, expected: string): Story {
  return {
    render: () => (
      <ApprovalPage total={4} kind="activate" rows={registerRows} selectedFeatures={{ live, rewards }} />
    ),
    play: async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      await expect(canvas.getByText("Not covered by this approval")).toBeVisible();
      await expect(canvas.getByText(expected)).toBeVisible();
      await expect(canvas.getByText("Lets this server save Study, Karaoke and Dance results.")).toBeVisible();
    },
  };
}

export const ActivateLive = activationWithFeatures(true, false, "Live");
export const ActivateRewards = activationWithFeatures(false, true, "Rewards");
export const ActivateLiveAndRewards = activationWithFeatures(true, true, "Live and Rewards");

export const Activating: Story = {
  name: "activating",
  render: () => <WaitPage kind="activating" />,
};
export const Live: Story = { name: "live", render: () => <StatusPage domain={domain} kind="live" /> };
