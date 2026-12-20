import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { sponsorReview, type MountedFunding } from "../media/live-storage-review.ts";
import { CheckoutUnavailable, type LiveCheckout } from "./live-checkout.ts";
import { Button } from "../design-system.ts";
import { LiveOrder, LivePaymentPage, ShareLink } from "./live-payment-status.tsx";

const handle = "7".repeat(64);
const purchase = "0x" + "4".repeat(64);

const community = "0x" + "3".repeat(64);
const amountDisplay = "6.0744323762749440 xBZZ";

function quote(phase: "review" | "preparing"): MountedFunding {
  return {
    method: "contract",
    network: "Gnosis",
    community,
    amountDisplay,
    contractAddress: "0x45a1502382541cd610cc9068e88727426b696293",
    phase,
    expiresAtMs: Date.now() + 3_600_000,
    transactions: phase === "review" ? [] : [
      { kind: "purchase", href: "https://gnosisscan.io/tx/" + purchase },
    ],
  };
}

function RecordedPurchase(props: { failFirstRead?: boolean; failVerification?: boolean }) {
  const funding = quote("preparing");
  const unexpected = async (): Promise<never> => {
    throw new Error("This example only reads and verifies a recorded purchase.");
  };
  let attempts = 0;
  let checks = 0;
  const client: LiveCheckout = {
    create: unexpected,
    reserve: unexpected,
    reserved: unexpected,
    paymentLink: unexpected,
    review: unexpected,
    status: async () => {
      if (props.failFirstRead && attempts++ === 0) throw new Error("Order unavailable");
      return { funding, view: sponsorReview(funding).view };
    },
    confirm: async (order, hash) => {
      if (order !== handle || hash !== purchase) return unexpected();
      if (props.failVerification && checks++ === 0) throw new CheckoutUnavailable(503);
      return { phase: "ready", tx: purchase, validUntilMs: Date.now() + 60_000 };
    },
  };
  return (
    <main class="mx-auto grid w-full min-w-0 max-w-lg gap-3 px-4 py-4 sm:gap-5 sm:px-5 sm:py-8">
      <div class="flex items-center justify-between gap-3">
        <h1 class="text-xl font-semibold">Set up a live stream</h1>
        <Button variant="ghost" onClick={fn()}>Close</Button>
      </div>
      <h2 class="break-words font-semibold">Saturday studio session</h2>
      <ShareLink label="Payment link" route="live-payment" handle={handle} />
      <LiveOrder
        handle={handle}
        community={funding.community}
        client={client}
        payer={"0x" + "1".repeat(40)}
        current={() => "fixture"}
        ready={fn()}
      />
    </main>
  );
}

const meta = {
  title: "Live/Flows/Storage payment",
  tags: ["flow"],
  component: RecordedPurchase,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "These orders are examples. The contract address is real. Never send tokens to it. The stories do not open a wallet or camera.",
      },
    },
  },
} satisfies Meta<typeof RecordedPurchase>;

export default meta;

export const AwaitingPayment: StoryObj<typeof meta> = {
  beforeEach: () => {
    const original = window.fetch;
    const funding = quote("review");
    window.fetch = async (input, init) => {
      if (input === "/api/public/live-payment/" + handle) return Response.json({ funding });
      return original(input, init);
    };
    return () => { window.fetch = original; };
  },
  render: () => (
    <main>
      <LivePaymentPage
        route={"#/live-payment/" + handle}
        community={community}
        session={null}
        signIn={fn()}
        leave={fn()}
      />
    </main>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(amountDisplay)).toBeVisible();
    await expect(canvas.getByText(/Fees in xDAI/)).toBeVisible();
    await expect(canvas.getByText("Never send tokens directly to this address.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Sign in to pay" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Connect wallet" })).toBeNull();
  },
};

export const VerifyPurchase: StoryObj<typeof meta> = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const link = canvas.getByRole("textbox", { name: "Payment link" });
    await expect(link).toHaveValue(location.origin + "/#/live-payment/" + handle);
    await expect(await canvas.findByText("Purchase recorded. Don’t pay again.")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Verify purchase" }));
    await expect(await canvas.findByText("Storage is ready.")).toBeVisible();
    await expect(canvas.getByRole("link", { name: /Purchase transaction/ })).toHaveAttribute(
      "href", "https://gnosisscan.io/tx/" + purchase,
    );
    await expect(canvas.getByRole("button", { name: "Open camera" })).toBeEnabled();
  },
};

export const RetryOrder: StoryObj<typeof meta> = {
  args: { failFirstRead: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Payment details are unavailable.");
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(await canvas.findByRole("button", { name: "Verify purchase" })).toBeEnabled();
    await expect(canvas.queryByRole("alert")).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
  },
};

export const VerificationFailed: StoryObj<typeof meta> = {
  args: { failVerification: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const verify = await canvas.findByRole("button", { name: "Verify purchase" });
    await userEvent.click(verify);
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "We couldn’t check the purchase. Verify it again before making another payment.",
    );
    await expect(verify).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
  },
};
