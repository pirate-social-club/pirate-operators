import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { PrimaryOpeningPage, PrimaryRecheckPage } from "./primary-recheck.tsx";

const meta = { title: "Wizard/Screens/Handshake server approval", tags: ["screen"] } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
const destination = { hostname: "studio.example", ipv4: "192.0.2.10" };
const approve = () => {};
export const Moved: Story = {
  render: () => <PrimaryRecheckPage {...destination} phones state="required" onApprove={approve} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(destination.hostname)).toBeVisible();
    await expect(canvas.getByText(destination.ipv4)).toBeVisible();
    await expect(canvas.getByText(/\.eth page will send phones to this address/)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Approve this server" })).toBeEnabled();
  },
};
export const Waiting: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="waiting" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("status")).toHaveTextContent("many hours");
    await expect(canvas.queryByRole("button")).toBeNull();
  },
};
export const CheckingLatest: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="checking" />,
};
export const Opening: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="opening" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("status")).toHaveTextContent("Opening your community");
    await expect(canvas.queryByRole("button")).toBeNull();
  },
};
export const NameNotReady: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="refused" />,
};
export const Unavailable: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="unavailable" />,
};
export const Expired: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="expired" onApprove={approve} />,
};
export const WrongWallet: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="unauthorized" onApprove={approve} />,
};
export const NewerApproval: Story = {
  render: () => <PrimaryRecheckPage {...destination} state="outdated" onApprove={approve} />,
};

export const FirstOpening: Story = {
  render: () => <PrimaryOpeningPage awaitingApproval={false} onSettings={() => {}} />,
};
export const WaitingForApproval: Story = {
  render: () => <PrimaryOpeningPage awaitingApproval onSettings={() => {}} />,
};
