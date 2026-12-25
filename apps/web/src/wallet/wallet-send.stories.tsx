import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { inArabic } from "../../test/story-language.ts";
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
      await sheet.findByText("Balance 12.4 test USDm"),
    ).toBeVisible();
    await userEvent.type(sheet.getByLabelText("To"), "0x123");
    await userEvent.click(sheet.getByRole("button", { name: "Next" }));
    await expect(await sheet.findByRole("alert")).toBeVisible();
    const to = sheet.getByLabelText("To");
    await userEvent.clear(to);
    await userEvent.type(to, walletSendStoryAddresses.recipient);
    const amount = sheet.getByLabelText("Amount");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    await userEvent.click(sheet.getByRole("button", { name: "Next" }));
    await expect(
      await sheet.findByRole("button", { name: "Send 5 test USDm" }),
    ).toBeEnabled();
    await expect(sheet.getByText("Up to 0.02 USDm")).toBeVisible();
    await userEvent.click(
      sheet.getByRole("button", { name: "Change" }),
    );
    await expect(
      await sheet.findByLabelText("Amount"),
    ).toHaveValue("5");
  },
};

export const PrepareFailureRecovery: Story = {
  args: { scenario: "prepare-failure" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByText("Balance 12.4 test USDm"),
    ).toBeVisible();
    await userEvent.type(
      sheet.getByLabelText("To"),
      walletSendStoryAddresses.recipient,
    );
    const amount = sheet.getByLabelText("Amount");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    await userEvent.click(sheet.getByRole("button", { name: "Next" }));
    await userEvent.click(
      await sheet.findByRole("button", { name: "Send 5 test USDm" }),
    );
    await expect(await sheet.findByRole("alert")).toHaveTextContent(
      "Nothing new was signed. Check your last send.",
    );
    await userEvent.click(
      sheet.getByRole("button", { name: "Cancel" }),
    );
    await expect(
      await sheet.findByRole("heading", { name: "Send cancelled" }),
    ).toBeVisible();
    await userEvent.click(sheet.getByRole("button", { name: "New send" }));
    await expect(await sheet.findByLabelText("To")).toHaveValue("");
  },
};

export const UnresolvedNetworkCheck: Story = {
  args: { scenario: "unresolved-reconcile" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    // The sheet looks by itself.
    await expect(
      await sheet.findByRole("heading", { name: "Sent" }),
    ).toBeVisible();
    await expect(sheet.getByRole("button", { name: "New send" })).toBeEnabled();
  },
};

/** Stops on the review step, which DetailsAndReview goes back from. */
export const Review: Story = {
  args: { scenario: "details-review" },
  play: async ({ canvasElement }) => {
    const sheet = within(await openSendDialog(canvasElement));
    await expect(await sheet.findByText("Balance 12.4 test USDm")).toBeVisible();
    await userEvent.type(sheet.getByLabelText("To"), walletSendStoryAddresses.recipient);
    const amount = sheet.getByLabelText("Amount");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    const next = sheet.getByRole("button", { name: "Next" });
    await waitFor(() => expect(next).toBeEnabled());
    await userEvent.click(next);
    await expect(
      await sheet.findByRole("button", { name: "Send 5 test USDm" }, { timeout: 5_000 }),
    ).toBeEnabled();
  },
};

/** A send as the sheet finds it, with exactly the buttons Paper draws for it. */
const recorded = (
  scenario: WalletSendStoryScenario,
  heading: string,
  line: string,
  buttons: string[],
  /** Reads that fail one after another end the looking early. */
  failedReads = 0,
): Story => ({
  args: { scenario },
  play: async ({ canvasElement }) => {
    const sheet = within(await openSendDialog(canvasElement));
    for (let read = 0; read < failedReads; read += 1) {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await expect(await sheet.findByRole("heading", { name: heading })).toBeVisible();
    await expect(sheet.getByText(line)).toBeVisible();
    for (const name of buttons)
      await expect(await sheet.findByRole("button", { name })).toBeEnabled();
    for (const name of ["Check again", "Retry this send", "Try again", "Cancel"])
      if (!buttons.includes(name)) await expect(sheet.queryByRole("button", { name })).toBeNull();
  },
});

/** The rest of Review is English only. */
export const ReviewArabic: Story = {
  ...Review,
  beforeEach: inArabic,
  play: async (context) => {
    await Review.play!(context);
    await expect(within(document.body).getByText("حتى \u20680.02 USDm\u2069")).toBeVisible();
  },
};
export const Sending = recorded("sending", "Sending", "5 test USDm to 0x9f2c…3a1c", []);
export const Declined = recorded("declined", "Couldn’t confirm the send", "Check your wallet before you send again.", ["Try again", "Cancel"]);
const failed = recorded("failed", "Send failed", "Your 5 test USDm didn’t move.", ["Try again"]);
export const Failed: Story = {
  ...failed,
  play: async (context) => {
    await failed.play!(context);
    const sheet = within(await openSendDialog(context.canvasElement));
    await expect(sheet.getByRole("link", { name: "View transaction" })).toHaveAttribute(
      "href", `https://testnet-mega.etherscan.io/tx/0x${"5a".repeat(32)}`,
    );
  },
};
/** The failed send has ended; trying again fills in a new one, to be reviewed first. */
export const TryFailedAgain: Story = {
  args: { scenario: "failed" },
  play: async ({ canvasElement }) => {
    const sheet = within(await openSendDialog(canvasElement));
    await userEvent.click(await sheet.findByRole("button", { name: "Try again" }));
    await expect(await sheet.findByLabelText("To")).toHaveValue(walletSendStoryAddresses.recipient);
    await expect(sheet.getByLabelText("Amount")).toHaveValue("5");
    await expect(sheet.getByRole("button", { name: "Next" })).toBeEnabled();
  },
};
export const Unconfirmed = recorded("unconfirmed", "Checking this send", "5 test USDm to 0x9f2c…3a1c", []);
export const CheckStopped = recorded(
  "check-stopped",
  "Couldn’t confirm the send",
  "Don’t send again yet.",
  ["Check again"],
  6,
);

/** The wallet takes recipient and amount itself, and answers with one of these. */
const answered = (scenario: WalletSendStoryScenario, heading: string, buttons: string[]): Story => ({
  args: { scenario },
  play: async ({ canvasElement }) => {
    const sheet = within(await openSendDialog(canvasElement));
    await userEvent.click(await sheet.findByRole("button", { name: "Continue in wallet" }));
    await expect(await sheet.findByRole("heading", { name: heading })).toBeVisible();
    for (const name of buttons)
      await expect(sheet.getByRole("button", { name })).toBeEnabled();
    if (!buttons.includes("Try again"))
      await expect(sheet.queryByRole("button", { name: "Try again" })).toBeNull();
  },
});
export const InWallet: Story = {
  args: { scenario: "hosted-details" },
  play: async ({ canvasElement }) => {
    const sheet = within(await openSendDialog(canvasElement));
    await expect(await sheet.findByRole("button", { name: "Continue in wallet" })).toBeEnabled();
  },
};
export const InWalletSent = answered("hosted-sent", "Sent", ["Done"]);
const failedInWallet = answered("hosted-failed", "Send failed", ["Try again", "Cancel"]);
export const InWalletFailed: Story = {
  ...failedInWallet,
  play: async (context) => {
    await failedInWallet.play!(context);
    const sheet = within(document.body);
    await expect(sheet.getByText(/Your test USDm didn’t move/)).toBeVisible();
    await expect(sheet.getByRole("link", { name: "View transaction" })).toBeVisible();
    await expect(sheet.queryByText("View transaction")).toBeNull();
  },
};
export const InWalletUnknown = answered("hosted-unknown", "Couldn’t confirm the send", ["Open wallet history"]);

export const AuthorizationExpired: Story = {
  args: { scenario: "authorization-expired" },
  play: async ({ canvasElement }) => {
    const dialog = await openSendDialog(canvasElement);
    const sheet = within(dialog);
    await expect(
      await sheet.findByText("Balance 12.4 test USDm"),
    ).toBeVisible();
    await userEvent.type(
      sheet.getByLabelText("To"),
      walletSendStoryAddresses.recipient,
    );
    const amount = sheet.getByLabelText("Amount");
    await userEvent.clear(amount);
    await userEvent.type(amount, "5");
    await userEvent.click(sheet.getByRole("button", { name: "Next" }));
    await expect(
      await sheet.findByText(
        "Your wallet authorization has ended. Use the usual sign-in to reconnect it before sending.",
      ),
    ).toBeVisible();
    await userEvent.click(sheet.getByRole("button", { name: "Sign in" }));
    await expect(
      await sheet.findByRole("button", { name: "Send 5 test USDm" }),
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
      sheet.queryByRole("button", { name: "Try again" }),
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
