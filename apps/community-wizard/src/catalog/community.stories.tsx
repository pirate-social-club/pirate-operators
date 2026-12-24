import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { CommunityPreview } from "./community-preview.tsx";

const meta = {
  id: "wizard-flows-community-preview",
  title: "Wizard/Flows/Community preview (prototype)",
  tags: ["flow"],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const StorageBeforeEns: Story = {
  render: () => <CommunityPreview start="name" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    const click = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
    await click("Continue");
    await expect(await screen.findByRole("heading", { name: "Connect storage" })).toBeVisible();
    await expect(screen.queryByRole("button", { name: /skip/i })).toBeNull();
    await click("Save");
    await click("Add ENS name");
    await click("Continue");
    await expect(await screen.findByText(/^ipns:\/\//)).toBeVisible();
  },
};

export const RecoverDns: Story = {
  render: () => <CommunityPreview start="domains" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    const click = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
    await expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await click("Add Web2 domain");
    await click("Continue");
    await click("Check");
    await expect(await screen.findByRole("alert")).toHaveTextContent("marked record");
    await expect(within(screen.getByRole("region", { name: "TXT record" })).getByRole("img", { name: "Found" })).toBeVisible();
    await expect(
      within(screen.getByRole("region", { name: "A record" })).getByText("Not found yet"),
    ).toBeVisible();
    await click("Check");
    await expect(await screen.findByText("songs.example.com · Home")).toBeVisible();
    await click("Continue");
    await expect(await screen.findByText(/Usernames need a Handshake TLD/)).toBeVisible();
  },
};

export const EnsOnly: Story = {
  render: () => <CommunityPreview start="domains" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    const click = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
    await click("Add ENS name");
    await click("Continue");
    await click("Check");
    await expect(await screen.findByText(/Ethereum takes/)).toBeVisible();
    await click("Continue");
    await expect(await screen.findByText("harbor.eth · Home")).toBeVisible();
    await expect(screen.getByText("Confirming")).toBeVisible();
  },
};

export const PricingCorrection: Story = {
  render: () => <CommunityPreview start="invalid-length-price" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    const review = screen.getByRole("button", { name: "Review prices" });
    await expect(review).toBeDisabled();
    await expect(screen.getByRole("alert")).toHaveTextContent("10 characters");
    const end = screen.getByLabelText("Range 2 end");
    await userEvent.clear(end);
    await userEvent.type(end, "7");
    await expect(screen.getByRole("alert")).toHaveTextContent("Prices can only stay the same or fall");
    await expect(review).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText("Range 3 offer"), "Free");
    await userEvent.click(review);
    await expect(await screen.findByRole("heading", { name: "Review paid usernames" })).toBeVisible();
    await expect(screen.getByText("$25.00")).toBeVisible();
  },
};

export const SkipTelegram: Story = {
  render: () => <CommunityPreview start="telegram" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    await userEvent.click(screen.getByRole("button", { name: "Skip Telegram" }));
    await userEvent.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await expect(await screen.findByText("Skipped")).toBeVisible();
    await expect(screen.getByText("1 of 3")).toBeVisible();
  },
};

export const ChangeHome: Story = {
  render: () => <CommunityPreview start="domains-added" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    await expect(screen.getByText("club.boys · Home")).toBeVisible();
    await expect(screen.queryByRole("button", { name: /Make home · harbor.eth/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Make home · songs.example.com" }));
    await expect(await screen.findByText("songs.example.com · Home")).toBeVisible();
    await expect(screen.getByText("club.boys")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(await screen.findByText("Use .boys")).toBeVisible();
  },
};

export const ConfirmHandshake: Story = {
  render: () => <CommunityPreview start="domains" />,
  play: async ({ canvasElement }) => {
    const screen = within(canvasElement);
    const click = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
    await click("Add Handshake TLD");
    await click("Continue");
    await click("Get records");
    await click("Check records");
    await expect(await screen.findByText("Confirming")).toBeVisible();
    await click("Check again");
    await click("Continue");
    await expect(await screen.findByText("club.boys · Home")).toBeVisible();
    await expect(screen.getByText("Connected")).toBeVisible();
  },
};
