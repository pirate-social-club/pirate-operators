import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { WalletSponsoredSendSheet } from "./established/wallet-sponsored-send-sheet.tsx";
import {
  createWalletSendStoryDependencies,
  walletSendStoryAddresses,
  type WalletSendStoryScenario,
} from "./wallet-story-fixtures.ts";

function WalletSendFixture(props: {
  scenario: WalletSendStoryScenario;
  onClose: () => void;
  onReload: () => void;
}) {
  return (
    <main class="min-h-screen bg-background p-6 text-foreground">
      <h1 class="sr-only">Wallet send</h1>
      <WalletSponsoredSendSheet
        accountId={walletSendStoryAddresses.accountId}
        personaId={walletSendStoryAddresses.personaId}
        walletAddress={walletSendStoryAddresses.sender}
        onClose={props.onClose}
        dependencies={createWalletSendStoryDependencies(
          props.scenario,
          props.onReload,
        )}
      />
    </main>
  );
}

const meta = {
  title: "Wallet/Flows/Send",
  tags: ["flow"],
  component: WalletSendFixture,
  args: {
    scenario: "details-review",
    onClose: fn(),
    onReload: fn(),
  },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Renders the real WalletSponsoredSendSheet over local dependency doubles. Covers details validation, quoted fee review, lost-prepare recovery, unresolved reconciliation, expired wallet authorization, palm-gated sends and schema-mismatch reload recovery without opening MOSS or submitting transactions.",
      },
    },
  },
} satisfies Meta<typeof WalletSendFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

async function openSendDialog(canvasElement: HTMLElement) {
  return within(canvasElement.ownerDocument.body).findByRole(
    "dialog",
    { name: "Send test USDm" },
    { timeout: 5000 },
  );
}

export const DetailsAndReview: Story = {
  args: { scenario: "details-review" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByText("Wallet balance: 12.4 test USDm"),
    ).toBeVisible();
    await userEvent.type(sheet.getByLabelText("Send to"), "0x123");
    await userEvent.click(sheet.getByRole("button", { name: "Continue" }));
    await expect(await sheet.findByRole("alert")).toBeVisible();
    const to = sheet.getByLabelText("Send to");
    await userEvent.clear(to);
    await userEvent.type(to, walletSendStoryAddresses.recipient);
    const amount = sheet.getByLabelText("Amount (test USDm)");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    await userEvent.click(sheet.getByRole("button", { name: "Continue" }));
    await expect(
      await sheet.findByRole("button", { name: "Authorize send" }),
    ).toBeEnabled();
    await expect(sheet.getByText("0.02 test USDm reserved")).toBeVisible();
    await userEvent.click(
      sheet.getByRole("button", { name: "Change details" }),
    );
    await expect(
      await sheet.findByLabelText("Amount (test USDm)"),
    ).toHaveValue("5");
  },
};

export const PrepareFailureRecovery: Story = {
  args: { scenario: "prepare-failure" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByText("Wallet balance: 12.4 test USDm"),
    ).toBeVisible();
    await userEvent.type(
      sheet.getByLabelText("Send to"),
      walletSendStoryAddresses.recipient,
    );
    const amount = sheet.getByLabelText("Amount (test USDm)");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    await userEvent.click(sheet.getByRole("button", { name: "Continue" }));
    await userEvent.click(
      await sheet.findByRole("button", { name: "Authorize send" }),
    );
    await expect(await sheet.findByRole("alert")).toHaveTextContent(
      "The send could not be recorded. Nothing was signed. Check its status.",
    );
    await userEvent.click(
      sheet.getByRole("button", { name: "Cancel prepared Send" }),
    );
    await expect(
      await sheet.findByText("This Send is cancelled."),
    ).toBeVisible();
    await userEvent.click(sheet.getByRole("button", { name: "New send" }));
    await expect(await sheet.findByLabelText("Send to")).toHaveValue("");
  },
};

export const UnresolvedNetworkCheck: Story = {
  args: { scenario: "unresolved-reconcile" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByText(
        "The network is checking this send. Check its status before any other action.",
      ),
    ).toBeVisible();
    await userEvent.click(
      sheet.getByRole("button", { name: "Refresh status" }),
    );
    await expect(
      await sheet.findByText(
        "This send is confirmed. The test USDm arrived at the recipient.",
      ),
    ).toBeVisible();
    await expect(sheet.getByRole("button", { name: "New send" })).toBeEnabled();
  },
};

export const AuthorizationExpired: Story = {
  args: { scenario: "authorization-expired" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByText("Wallet balance: 12.4 test USDm"),
    ).toBeVisible();
    await userEvent.type(
      sheet.getByLabelText("Send to"),
      walletSendStoryAddresses.recipient,
    );
    const amount = sheet.getByLabelText("Amount (test USDm)");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    await userEvent.click(sheet.getByRole("button", { name: "Continue" }));
    await expect(
      await sheet.findByText(
        "Your wallet authorization has ended. Use the usual sign-in to reconnect it before sending.",
      ),
    ).toBeVisible();
    await userEvent.click(sheet.getByRole("button", { name: "Sign in" }));
    await expect(
      await sheet.findByRole("button", { name: "Authorize send" }),
    ).toBeEnabled();
  },
};

export const PalmRequired: Story = {
  args: { scenario: "palm-required" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByRole("button", { name: "Verify palm" }),
    ).toBeEnabled();
    await expect(
      sheet.queryByRole("button", { name: "Authorize recorded send" }),
    ).toBeNull();
  },
};

export const UnavailableReload: Story = {
  args: { scenario: "unavailable-reload" },
  play: async ({ args, canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    const alerts = await sheet.findAllByRole("alert");
    await expect(alerts[0]).toHaveTextContent(
      "Wallet information could not be checked. Reload the page and check the recorded send before continuing.",
    );
    await userEvent.click(
      sheet.getByRole("button", { name: "Reload wallet" }),
    );
    await expect(args.onReload).toHaveBeenCalledOnce();
  },
};
