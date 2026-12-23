import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { Web2UpgradeApprovalView } from "../../../../deploy/linux/web2-upgrade-approval-view.ts";
import { UpgradeApprovalPage } from "../upgrade-approval.tsx";

// What the upgrade page says at its button, or where the button was. Tagged
// "part": it is one long document, and a screen story must fit its view.
const meta = {
  title: "Wizard/Parts/Upgrade approval",
  tags: ["part"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const view: Web2UpgradeApprovalView = {
  schema: "pirate.web2-upgrade-approval-view/1",
  planDigest: "1".repeat(64),
  state: "review",
  address: "https://songs.example.com",
  note: ["Uploads resume after a lost connection."],
  kind: "release",
  changes: [
    { label: "Version", text: "1a2b3c4d5e6f → 6f5e4d3c2b1a" },
    { label: "Program image", text: "0a1b2c3d4e5f → 5f4e3d2c1b0a" },
    { label: "Installation", text: "1 → 2" },
  ],
  unchanged: ["Your address, https://songs.example.com", "Your community and the account that owns it"],
  during: ["Your community is offline for a few minutes."],
  reviewer: { releaseId: "release-2", keySha256: "2".repeat(64) },
  approveBeforeMs: Date.UTC(2027, 0, 15, 12),
  details: [{ label: "Release folder", text: "/srv/releases/1 → /srv/releases/2" }],
  // Of what is signed, the page only names the account's last four characters.
  signing: {
    origin: "https://signing.example.com",
    controller: "0x" + "3".repeat(36) + "4a9f",
    requestDigest: "0x" + "4".repeat(64),
    data: {} as Web2UpgradeApprovalView["signing"]["data"],
  },
};

export const WaitingForMoss: Story = {
  name: "waiting-for-moss",
  render: () => <UpgradeApprovalPage busy moss="waiting" view={view} />,
};
export const MossWindowClosed: Story = {
  name: "moss-window-closed",
  render: () => <UpgradeApprovalPage moss="closed" view={view} />,
};
export const NetworkLate: Story = {
  name: "network-late",
  render: () => <UpgradeApprovalPage busy moss="late" view={view} />,
};
export const Approved: Story = {
  name: "approved",
  render: () => <UpgradeApprovalPage view={{ ...view, state: "approved" }} />,
};
export const MossAccountChanged: Story = {
  name: "moss-account-changed",
  render: () => (
    <UpgradeApprovalPage
      failure={{ text: "Choose the account that owns this community.", code: "web2_wallet_account_changed" }}
      view={view}
    />
  ),
};
const { reviewer: _reviewer, ...shipped } = view;
export const ReleaseDigest: Story = {
  name: "release-digest",
  render: () => (
    <UpgradeApprovalPage view={{ ...shipped, release: { version: "6f5e4d3c2b1a", digest: "5".repeat(64) } }} />
  ),
};
