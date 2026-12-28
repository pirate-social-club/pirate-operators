import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import {
  AddDomainPage,
  AddressesPage,
  ApprovalPage,
  ConnectDomainPage,
  ConnectWalletPage,
  NamePage,
  StoragePage,
} from "./setup-pages.tsx";
import { RegisterApprovalPage } from "./wallet-pages.tsx";
import { SpeechPage } from "./speech-pages.tsx";
import { PublishingWaitPage, StatusPage, WaitPage } from "./setup-states.tsx";
import { activateTerms, domain, installRows, publishRows, publishTerms, records, registerRows } from "./setup-story-fixtures.ts";

// Setup with activity activation enabled. All four approvals belong to the same installation.
const meta = {
  title: "Wizard/Screens/Setup",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};

export const Name: Story = { name: "name", render: () => <NamePage value="Harbor Lights" /> };
export const Addresses: Story = { name: "addresses", render: () => <AddressesPage onBack={back} /> };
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
  render: () => <AddressesPage onBack={back} domain={domain} />,
};
export const AddressesDomainElsewhere: Story = {
  name: "addresses-domain-elsewhere",
  render: () => <AddressesPage onBack={back} domain={domain} domainStatus="points-elsewhere" />,
};
export const AddressesHandshakeName: Story = {
  name: "addresses-handshake-name",
  render: () => <AddressesPage onBack={back} domain={domain} handshakeName="club.example-name" />,
};
export const Storage: Story = {
  name: "storage",
  render: () => <StoragePage onBack={back} value="FBK3X9M2QW7RT5LP" />,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("link", { name: "Filebase" })).toBeVisible();
  },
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
async function checkApprovalCount(root: HTMLElement, expected: string) {
  const canvas = within(root);
  const steps = canvas.getByRole("navigation", { name: "Setup steps" });
  const count = canvas.getByText(expected, { exact: true });
  await expect(count).toBeVisible();
  await expect(steps.querySelector('[aria-current="step"]')).toContainElement(count);
  const label = within(steps).getByText("Approve").getBoundingClientRect();
  const box = count.getBoundingClientRect();
  await expect(box.left).toBeGreaterThanOrEqual(label.right);
  await expect(box.right).toBeLessThanOrEqual(window.innerWidth);
  await expect(Math.abs(box.top + box.height / 2 - label.top - label.height / 2)).toBeLessThan(2);
}

export const RegisterRailCount: Story = {
  render: () => <RegisterApprovalPage countInRail total={3} rows={registerRows} onBack={back} error="not-finished" />,
  play: async ({ canvasElement }) => {
    await checkApprovalCount(canvasElement, "1 of 3");
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("button", { name: "Back" })).toBeVisible();
    await expect(canvas.getByRole("alert")).toHaveTextContent("Approval didn’t finish.");
  },
};
export const ActivateRailCount: Story = {
  render: () => <ApprovalPage countInRail total={4} kind="activate" rows={registerRows} terms={activateTerms} />,
  play: async ({ canvasElement }) => {
    await checkApprovalCount(canvasElement, "4 of 4");
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
    await expect(canvas.getByRole("button", { name: "Approve" })).toBeEnabled();
  },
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
  render: () => <PublishingWaitPage />,
};
export const PublishApprove: Story = {
  name: "publish-approve",
  render: () => <ApprovalPage total={4} kind="publish" rows={publishRows} terms={publishTerms} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("Post fees")).not.toBeVisible();
    await expect(canvas.getAllByRole("button", { name: "Approve" })).toHaveLength(1);
  },
};
export const PublishDetails: Story = {
  name: "publish-details",
  render: () => <ApprovalPage total={4} kind="publish" rows={publishRows} terms={publishTerms} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText("Details"));
    await expect(canvas.getByText("Post fees")).toBeVisible();
  },
};
export const ActivateApprove: Story = {
  name: "activate-approve",
  render: () => <ApprovalPage total={4} kind="activate" rows={registerRows} terms={activateTerms} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { name: "Turn on Study, Karaoke and Dance" })).toBeVisible();
    await expect(canvas.getByText("Turns on posting, and saves Study, Karaoke and Dance results.")).toBeVisible();
  },
};
export const ActivateDetails: Story = {
  name: "activate-details",
  render: () => <ApprovalPage total={4} kind="activate" rows={registerRows} terms={activateTerms} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText("Details"));
    await expect(canvas.getByText("Dance results decided by")).toBeVisible();
  },
};
export const Activating: Story = {
  name: "activating",
  render: () => <WaitPage kind="activating" />,
};
export const Live: Story = { name: "live", render: () => <StatusPage domain={domain} kind="live" /> };
