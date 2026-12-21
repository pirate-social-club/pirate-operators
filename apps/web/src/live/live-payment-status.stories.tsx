import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import type { CommunitySessionView } from "../api-contract.ts";
import { sponsorReview, type MountedFunding } from "../media/live-storage-review.ts";
import { CheckoutUnavailable, type LiveCheckout } from "./live-checkout.ts";
import { Button } from "../design-system.ts";
import { LiveOrder, LivePaymentPage, ShareLink } from "./live-payment-status.tsx";

const handle = "7".repeat(64);
const invite = "1".repeat(64);
const inviteRoute = "#/live-invite/" + invite;
const purchase = "0x" + "4".repeat(64);
const order = "0x" + "5".repeat(64);
const payer = "0x" + "1".repeat(40);
const owner = "0x" + "2".repeat(40);
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const community = "0x" + "3".repeat(64);
const amountDisplay = "6.0744323762749440 xBZZ";
const perChunk = 28965150720n;
const total = perChunk << 21n;
const hexWord = (value: string) => value.replace(/^0x/, "").padStart(64, "0");

const reviewTerms = {
  community,
  payer,
  owner,
  order,
  token,
  perChunk: String(perChunk),
  total: String(total),
  depth: 21,
  bucketDepth: 16,
  immutable: true,
  approval: "0x095ea7b3" + hexWord(postage) + hexWord(total.toString(16)),
  purchase: "0x5239af71" + hexWord(owner) + hexWord(perChunk.toString(16)) +
    hexWord("15") + hexWord("10") + hexWord(order) + hexWord("1"),
};

const sponsorSession = {
  authenticated: true,
  authorId: "0x" + "1".repeat(64),
  mossAddress: payer,
  csrf: "fixture",
  creator: null,
  pendingConnection: null,
  publisher: false,
  publicResults: "off",
} as unknown as CommunitySessionView;

async function storageSlot(orderId: string, payerAddress: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(orderId + ":" + payerAddress.toLowerCase())),
  );
  return "pirate.live-payment.v1." + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function storedPurchaseFixture(receiptStatus: "pending" | "mined" | "reverted") {
  return async () => {
    const slot = await storageSlot(order, payer);
    const previousSlot = localStorage.getItem(slot);
    localStorage.setItem(slot, "buy:" + purchase);
    const previousWallet = Object.getOwnPropertyDescriptor(window, "ethereum");
    Object.defineProperty(window, "ethereum", {
      configurable: true,
      writable: true,
      value: {
        async request({ method, params }: { method: string; params?: unknown[] }) {
          switch (method) {
            case "eth_requestAccounts":
            case "eth_accounts":
              return [payer];
            case "eth_chainId":
              return "0x64";
            case "eth_getCode":
              return "0x";
            case "eth_getTransactionReceipt":
              if (params?.[0] !== purchase || receiptStatus === "pending") return null;
              return {
                status: receiptStatus === "mined" ? "0x1" : "0x0",
                transactionHash: purchase,
                from: payer,
                to: postage,
              };
            default:
              throw new Error("Unexpected wallet request in story: " + method);
          }
        },
        on() {},
        removeListener() {},
      },
    });
    return () => {
      if (previousSlot === null) localStorage.removeItem(slot);
      else localStorage.setItem(slot, previousSlot);
      if (previousWallet) Object.defineProperty(window, "ethereum", previousWallet);
      else delete (window as Window & { ethereum?: unknown }).ethereum;
    };
  };
}

function quote(phase: "review" | "preparing" | "released"): MountedFunding {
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

function StoredPurchase() {
  const funding = quote("review");
  const unexpected = async (): Promise<never> => {
    throw new Error("This example only inspects a submitted purchase.");
  };
  const client: LiveCheckout = {
    create: unexpected,
    reserve: unexpected,
    reserved: unexpected,
    paymentLink: unexpected,
    status: async () => ({ funding, view: sponsorReview(funding).view }),
    review: async () => ({ handle, chainId: 100, funding: { ...funding, review: reviewTerms } }),
    confirm: async () => ({ phase: "waiting" }),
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
        payer={payer}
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

export const SubmittedAfterReload: StoryObj<typeof meta> = {
  beforeEach: storedPurchaseFixture("pending"),
  render: () => <StoredPurchase />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Review wallet order" }));
    await expect(
      await canvas.findByText("This browser already submitted a purchase. Don’t pay again."),
    ).toBeVisible();
    await expect(canvas.getByRole("link", { name: /Purchase transaction/ })).toHaveAttribute(
      "href", "https://gnosisscan.io/tx/" + purchase,
    );
    await expect(canvas.queryByText(/Approve the exact amount, then buy storage/)).toBeNull();
    await expect(canvas.queryByText(/Start within about four days/)).toBeNull();
    await expect(canvas.getByRole("button", { name: "Connect wallet" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Approve xBZZ" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Buy storage" })).toBeNull();
  },
};

export const MinedReceipt: StoryObj<typeof meta> = {
  beforeEach: storedPurchaseFixture("mined"),
  render: () => <StoredPurchase />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Review wallet order" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Connect wallet" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Check wallet" }));
    await expect(await canvas.findByText("Purchase mined. Verify it to confirm storage.")).toBeVisible();
    await expect(canvas.queryByText("This browser already submitted a purchase. Don’t pay again.")).toBeNull();
    await expect(canvas.getByRole("link", { name: /Purchase transaction/ })).toHaveAttribute(
      "href", "https://gnosisscan.io/tx/" + purchase,
    );
    await expect(canvas.queryByRole("button", { name: "Approve xBZZ" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Buy storage" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
    await expect(canvas.getByRole("button", { name: "Verify purchase" })).toBeEnabled();
  },
};

export const RevertedReceipt: StoryObj<typeof meta> = {
  beforeEach: storedPurchaseFixture("reverted"),
  render: () => <StoredPurchase />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Review wallet order" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Connect wallet" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Check wallet" }));
    await expect(
      await canvas.findByText("The purchase reverted. Check the transaction and payment status before starting a new order."),
    ).toBeVisible();
    await expect(canvas.queryByText("This browser already submitted a purchase. Don’t pay again.")).toBeNull();
    await expect(canvas.getByRole("link", { name: /Purchase transaction/ })).toHaveAttribute(
      "href", "https://gnosisscan.io/tx/" + purchase,
    );
    await expect(canvas.queryByRole("button", { name: "Approve xBZZ" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Buy storage" })).toBeNull();
    await expect(canvas.getByRole("button", { name: "Verify purchase" })).toBeEnabled();
  },
};

export const ReserveWaitingForPriceUpdate: StoryObj<typeof meta> = {
  beforeEach: () => {
    const previousHref = location.href;
    const originalFetch = window.fetch;
    history.replaceState(null, "", location.pathname + location.search + inviteRoute);
    window.fetch = async (input, init) => {
      if (input === "/api/live/setup/reserve/" + invite && init?.method === "POST") {
        return Response.json({ error: "live_quote_settling", waitingFor: "price_update" }, { status: 503 });
      }
      return originalFetch(input, init);
    };
    return () => {
      window.fetch = originalFetch;
      history.replaceState(null, "", previousHref);
    };
  },
  render: () => (
    <main>
      <LivePaymentPage
        route={inviteRoute}
        community={community}
        session={sponsorSession}
        signIn={fn()}
        leave={fn()}
      />
    </main>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const reserve = await canvas.findByRole("button", { name: "Reserve storage" });
    await userEvent.click(reserve);
    await expect(await canvas.findByRole("status")).toHaveTextContent(
      /Swarm is updating its storage price\..*Nothing is reserved yet\./,
    );
    await expect(reserve).toBeDisabled();
  },
};

export const ReleasedOrder: StoryObj<typeof meta> = {
  beforeEach: () => {
    const original = window.fetch;
    const funding = quote("released");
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
    await expect(
      await canvas.findByText("This storage no longer covers a full replay. The host can set up a new stream."),
    ).toBeVisible();
    await expect(canvas.queryByText(/Purchase recorded/)).toBeNull();
    await expect(canvas.getByRole("link", { name: /Purchase transaction/ })).toHaveAttribute(
      "href", "https://gnosisscan.io/tx/" + purchase,
    );
    await expect(canvas.queryByRole("button", { name: "Sign in to pay" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Review wallet order" })).toBeNull();
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
  },
};
