import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { onCleanup } from "solid-js";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { deviceRunsVerifierApp } from "../lib/verifier-device.ts";
import { toast, Toaster } from "../design-system.ts";
import { LiveRewardWallet } from "../live/rewards.tsx";
import { WalletPage, type WalletPageProps } from "../live/wallet-page.tsx";
import { VerifySheet } from "../verification/verify-sheet.tsx";
import type { LocaleCode } from "../locale.ts";
import {
  createWalletStoryData,
  type WalletStoryScenario,
} from "./wallet-story-fixtures.ts";

function WalletRouteFixture(props: {
  scenario: WalletStoryScenario;
  locale?: LocaleCode;
}) {
  const initialUrl =
    typeof location === "undefined"
      ? null
      : `${location.pathname}${location.search}${location.hash}`;
  onCleanup(() => {
    toast.clear();
    if (
      initialUrl &&
      typeof location !== "undefined" &&
      (location.pathname === "/verify/very" || location.pathname === "/wallet")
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
        locale={props.locale}
      />
      <Toaster />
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

// The shared check over the Wallet. The claim and send screens are unchanged.
export const ProveHumanOverWallet: Story = {
  name: "Prove you're human over the Wallet (planned)",
  render: (args) => (
    <>
      <WalletRouteFixture {...args} />
      <VerifySheet
        state={{ step: "start" }}
        device={window.matchMedia("(max-width: 767px)").matches ? "iphone" : "desktop"}
        onChoose={fn()}
        onOpenApp={fn()}
        onBack={fn()}
        onCancel={fn()}
        onRetry={fn()}
        onClose={fn()}
      />
    </>
  ),
};

export const Loading: Story = {
  args: { scenario: "loading" },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("status", { name: "Loading wallets…" }),
    ).toHaveTextContent("Loading wallets…");
  },
};

export const LoadFailure: Story = {
  args: { scenario: "failure" },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("alert", {}, { timeout: 15_000 }),
    ).toHaveTextContent("Couldn’t read your wallet right now.");
    await expect(
      within(canvasElement).getByRole("button", { name: "Try again" }),
    ).toBeEnabled();
  },
};

export const UnavailableArabic: Story = {
  args: { scenario: "failure", locale: "ar" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvasElement.ownerDocument.documentElement).toHaveAttribute(
      "dir",
      "ltr",
    );
    const alert = await canvas.findByRole("alert", {}, { timeout: 15_000 });
    await expect(alert).toHaveAttribute("lang", "ar");
    await expect(alert).toHaveAttribute("dir", "rtl");
    await expect(alert).toHaveTextContent("المحفظة غير متاحة");
    await expect(alert).toHaveTextContent("تعذّرت قراءة محفظتك الآن.");
    await expect(
      canvas.getByRole("button", { name: "حاول مرة أخرى" }),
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
    await expect(canvas.getAllByText("Entered")).toHaveLength(2);
    for (const word of ["Checking", "No prize", "Not entered"])
      await expect(canvas.getByText(word)).toBeVisible();
  },
};

/** Presses Claim on the card, then on the sheet that names the wallet. */
async function claimWin(canvasElement: HTMLElement) {
  await userEvent.click(
    await within(canvasElement).findByRole("button", { name: "Claim" }),
  );
  const sheet = within(
    await within(canvasElement.ownerDocument.body).findByRole("dialog"),
  );
  await expect(sheet.getByText(/^Pays to /)).toBeVisible();
  await userEvent.click(sheet.getByRole("button", { name: "Claim" }));
}

export const ConfirmClaim: Story = {
  args: { scenario: "claimable" },
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: "Claim" }),
    );
    await expect(
      await within(canvasElement.ownerDocument.body).findByText(/^Pays to /),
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
    await expect(canvas.getByText("You won $5.00")).toBeVisible();
    await expect(canvas.getByText("Not paid yet")).toBeVisible();
    await expect(canvas.getByText("+$1.25")).toBeVisible();
    await expect(canvas.getByText("Can’t claim")).toBeVisible();
  },
};

/** Several prizes are one card, and one Claim is for all of them. */
export const ClaimSeveral: Story = {
  args: { scenario: "claim-several" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("You won $7.00")).toBeVisible();
    await expect(canvas.getByText("2 prizes")).toBeVisible();
  },
};

export const ClaimEnding: Story = {
  args: { scenario: "claim-ending" },
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText("3 days left")).toBeVisible();
  },
};

/** The claim is on its way: the button keeps its width and holds a spinner. */
export const Claiming: Story = {
  args: { scenario: "claiming" },
  play: async ({ canvasElement }) => {
    await claimWin(canvasElement);
    const button = await within(canvasElement).findByRole("button", { name: "Claim" });
    await waitFor(() => expect(button).toHaveAttribute("aria-busy", "true"));
    await expect(button).toBeDisabled();
  },
};

export const ClaimEndingArabic: Story = {
  args: { scenario: "claim-ending", locale: "ar" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "المطالبة" })).toBeEnabled();
    await expect(canvas.getByText(/^بقي /)).toBeVisible();
  },
};

/** Every state of a prize and of a drawing. */
export const ActivityEveryState: Story = {
  args: { scenario: "activity" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const text of ["Sending", "Not paid yet", "Not confirmed yet", "Can’t claim", "Expired", "+$5.00", "+$0.0005", "No prize"])
      await expect(await canvas.findByText(text)).toBeVisible();
  },
};

export const ActivityArabic: Story = {
  args: { scenario: "activity", locale: "ar" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const text of ["جارٍ الإرسال", "لم تُدفع بعد", "لا يمكن المطالبة بها", "+$0.0005"])
      await expect(await canvas.findByText(text)).toBeVisible();
  },
};

export const CannotClaimDetail: Story = {
  args: { scenario: "activity" },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: /Can’t claim/ }));
    const sheet = await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Can’t claim" });
    await expect(within(sheet).getByText("Your palm is linked to another account.")).toBeVisible();
  },
};

export const NotConfirmedDetail: Story = {
  args: { scenario: "activity" },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole("button", { name: /Not confirmed yet/ }));
    await expect(
      await within(canvasElement.ownerDocument.body).findByText("The payment may already be on its way."),
    ).toBeVisible();
  },
};

export const VerifyToClaim: Story = {
  args: { scenario: "verify-claim" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    await claimWin(canvasElement);
    await expect(
      await body.findByRole("heading", { name: "Prove you’re human" }),
    ).toBeVisible();
    await expect(
      await body.findByAltText("Scan with Very to verify this claim"),
    ).toBeVisible();
    await expect(
      body.getByText(deviceRunsVerifierApp() ? "Use the Very app." : "Scan with the Very app on your phone."),
    ).toBeVisible();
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
    await claimWin(canvasElement);
    await expect(
      await body.findByAltText("Scan with Very to verify this claim"),
    ).toBeVisible();
    await expect(body.queryByRole("link", { name: "Open Very" })).toBeNull();
    await expect(
      body.getByRole("button", { name: "Cancel" }),
    ).toBeEnabled();
  },
};

export const ClaimFailureRetry: Story = {
  args: { scenario: "claim-retry" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await claimWin(canvasElement);
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "Couldn’t confirm the claim. Try again.",
    );
    await claimWin(canvasElement);
    await expect(
      await canvas.findByText("Not paid yet"),
    ).toBeVisible();
  },
};

export const ClaimExpired: Story = {
  args: { scenario: "claim-expired" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await claimWin(canvasElement);
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "This reward can no longer be claimed.",
    );
    await expect(canvas.queryByRole("button", { name: "Claim" })).toBeNull();
  },
};

// A phone waits for this tap. A computer asks for the code on the Claim click.
async function tapOpenVeryOnPhone(canvasElement: HTMLElement) {
  if (!deviceRunsVerifierApp()) return;
  const body = within(canvasElement.ownerDocument.body);
  await userEvent.click(await body.findByRole("button", { name: "Open Very" }));
}

export const ClaimSubjectConflict: Story = {
  args: { scenario: "claim-conflict" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await claimWin(canvasElement);
    await tapOpenVeryOnPhone(canvasElement);
    const sheet = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Palm already used" }),
    );
    await expect(sheet.getByText("It’s linked to another account.")).toBeVisible();
    await expect(sheet.queryByRole("button", { name: "New code" })).toBeNull();
    await expect(await canvas.findByText("Can’t claim")).toBeInTheDocument();
  },
};

export const ClaimOpeningRecovery: Story = {
  args: { scenario: "claim-opening" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await claimWin(canvasElement);
    await tapOpenVeryOnPhone(canvasElement);
    const phone = deviceRunsVerifierApp();
    const sheet = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog", {
        name: phone ? "Very didn’t open" : "Couldn’t load the code",
      }),
    );
    await expect(
      sheet.getByRole("button", { name: phone ? "Open Very" : "New code" }),
    ).toBeEnabled();
  },
};

/** The numbers stay, and the toast says that they are from before. */
export const RefreshFailed: Story = {
  args: { scenario: "refresh-failure" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Refresh balances" }),
    );
    await expect(
      await canvas.findByText("These are the numbers from before."),
    ).toBeVisible();
    await expect(canvas.getByText("$12.40")).toBeVisible();
  },
};

export const RefreshFailedArabic: Story = {
  args: { scenario: "refresh-failure", locale: "ar" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Refresh balances" }),
    );
    await expect(await canvas.findByText(/^هذه هي الأرقام السابقة\./)).toBeVisible();
  },
};

export const RefreshFailureRecovery: Story = {
  args: { scenario: "refresh-failure" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("$12.40")).toBeVisible();
    await userEvent.click(
      canvas.getByRole("button", { name: "Refresh balances" }),
    );
    await expect(await canvas.findByText("Couldn’t refresh")).toBeVisible();
    await expect(canvas.queryByText(/Failed to fetch/)).toBeNull();
    await expect(canvas.getByText("$12.40")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Refresh balances" }));
    await waitFor(() => expect(canvas.queryByText("Couldn’t refresh")).toBeNull());
    await expect(canvas.getByText("$12.40")).toBeVisible();
  },
};

// A community without rewards, and a visitor. The page is the one the app
// mounts at /wallet; only its session and community answers are supplied here.
function WalletPageFixture(props: Partial<WalletPageProps>) {
  return (
    <div class="min-h-screen bg-background text-foreground">
      <WalletPage
        pathname="/wallet"
        session={{
          csrf: "catalog-session",
          mossAddress: "0x7a3f00000000000000000000000000000000c21d",
        }}
        ready
        rewards={false}
        rewardsReady
        status=""
        canSignIn
        busy={false}
        onSignIn={fn()}
        {...props}
      />
    </div>
  );
}

export const NoRewards: Story = {
  render: () => <WalletPageFixture />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "Receive" }),
    );
    const dialog = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog"),
    );
    await expect(
      dialog.getByText("0x7a3f00000000000000000000000000000000c21d"),
    ).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Close" }));
    await expect(canvas.queryByRole("button", { name: "Send" })).toBeNull();
    await expect(canvas.queryByText("Rewards")).toBeNull();
  },
};

export const SignedOut: Story = {
  render: () => <WalletPageFixture session={null} />,
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("button", { name: "Sign in" }),
    ).toBeEnabled();
  },
};

export const CheckingSession: Story = {
  render: () => <WalletPageFixture session={null} ready={false} />,
};
