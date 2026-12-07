import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { onCleanup } from "solid-js";
import { expect, fn, userEvent, within } from "storybook/test";
import { LiveRewardWallet } from "../live/rewards.tsx";
import {
  createWalletStoryData,
  type WalletStoryScenario,
} from "./wallet-story-fixtures.ts";

function WalletRouteFixture(props: { scenario: WalletStoryScenario }) {
  const initialUrl =
    typeof location === "undefined"
      ? null
      : `${location.pathname}${location.search}${location.hash}`;
  onCleanup(() => {
    if (
      initialUrl &&
      typeof location !== "undefined" &&
      location.pathname === "/verify/very"
    ) {
      history.replaceState(null, "", initialUrl);
    }
  });
  return (
    <div class="min-h-screen bg-background p-6 text-foreground">
      <LiveRewardWallet
        csrf="catalog-session"
        onExit={fn()}
        data={createWalletStoryData(props.scenario)}
      />
    </div>
  );
}

const meta = {
  title: "Wallet/Screens/Portfolio",
  tags: ["screen"],
  component: WalletRouteFixture,
  args: { scenario: "ready" },
  render: (args) => <WalletRouteFixture {...args} />,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Renders the real LiveRewardWallet route and its controller. The RewardsData port supplies production-shaped wallet data; no MOSS connection, balance request, signing, claim, send or chain operation runs. Loading, load failure, zero balance and Receive exercise states the production data contract can actually represent.",
      },
    },
  },
} satisfies Meta<typeof WalletRouteFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {};

export const Loading: Story = {
  args: { scenario: "loading" },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("status", { name: "" }),
    ).toHaveTextContent("Loading wallets…");
  },
};

export const LoadFailure: Story = {
  args: { scenario: "failure" },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("alert", {}, { timeout: 15_000 }),
    ).toHaveTextContent("Your wallets could not be loaded.");
    await expect(
      within(canvasElement).getByRole("button", { name: "Try again" }),
    ).toBeEnabled();
  },
};

export const ZeroBalance: Story = { args: { scenario: "zero" } };

export const Receive: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: /^Receive$/ }),
    );
    await expect(
      await within(canvasElement.ownerDocument.body).findByRole("dialog"),
    ).toBeVisible();
  },
};

export const MegapotShares: Story = {
  args: { scenario: "megapot-shares" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("group", { name: "Pool winnings" }),
    ).toBeVisible();
    await expect(
      canvas.getByText(/Drawing pending\. A prize is not guaranteed\./),
    ).toBeVisible();
    await expect(
      canvas.getByText(/Eligibility is still being checked\./),
    ).toBeVisible();
    await expect(
      canvas.getByText(/Lottery winnings recorded\./),
    ).toBeVisible();
    await expect(
      canvas.getByText(/This drawing had no prize\./),
    ).toBeVisible();
    await expect(
      canvas.getByText(/You did not qualify for this drawing\./),
    ).toBeVisible();
  },
};

export const ClaimableWinnings: Story = {
  args: { scenario: "claimable" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("button", { name: "Claim" }),
    ).toBeEnabled();
    await expect(canvas.getByText("Held for you")).toBeVisible();
    await expect(canvas.getByText("Claimed")).toBeVisible();
    await expect(canvas.getByText("Sent to your wallet")).toBeVisible();
    await expect(canvas.getByText("Held")).toBeVisible();
  },
};

export const VerifyToClaim: Story = {
  args: { scenario: "verify-claim" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Claim" }),
    );
    await expect(
      await body.findByRole("heading", { name: "Claim 5.00 test USDm" }),
    ).toBeVisible();
    await expect(
      body.getByRole("button", { name: "Scan palm" }),
    ).toBeEnabled();
    await expect(
      body.getByRole("button", { name: "Cancel" }),
    ).toBeEnabled();
    await expect(body.queryByText(/Waiting for Very/)).toBeNull();
  },
};

export const ClaimWaiting: Story = {
  args: { scenario: "verify-claim" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Claim" }),
    );
    await userEvent.click(
      await body.findByRole("button", { name: "Scan palm" }),
    );
    await expect(
      await body.findByText("Scan with the Very app"),
    ).toBeVisible();
    await expect(
      body.getByText(/Waiting for Very|Open Very to scan your palm/),
    ).toBeVisible();
    await expect(
      body.getByRole("link", { name: "Open Very" }),
    ).toBeVisible();
    await expect(
      body.getByRole("button", { name: "Cancel" }),
    ).toBeEnabled();
  },
};
