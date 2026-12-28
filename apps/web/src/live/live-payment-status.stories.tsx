import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import type { CommunitySessionView } from "../api-contract.ts";
import { serverClock } from "../media/live-site-time.ts";
import { sponsorReview, type MountedFunding } from "../media/live-storage-review.ts";
import { CheckoutUnavailable, type LiveCheckout } from "./live-checkout.ts";
import { LiveBroadcastMount } from "./live-broadcast-mount.tsx";
import { LiveOrder, LivePaymentPage } from "./live-payment-status.tsx";

const handle = "7".repeat(64);
const storageWarning = "If the storage server is lost, a backup can’t recover this payment.";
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

interface WalletFixture {
  chain?: string;
  account?: string;
  /** What the wallet already allows for storage. */
  allowance?: bigint;
  /** Never answers, as while the payer reads the request. */
  asks?: boolean;
  /** A purchase this browser sent earlier, and what became of it. */
  sent?: "pending" | "mined" | "reverted";
}
const hex = (value: bigint) => "0x" + value.toString(16).padStart(64, "0");

function walletFixture(options: WalletFixture = {}) {
  return async () => {
    const slot = await storageSlot(order, payer);
    const previousSlot = localStorage.getItem(slot);
    if (options.sent) localStorage.setItem(slot, "buy:" + purchase);
    else localStorage.removeItem(slot);
    const previousWallet = Object.getOwnPropertyDescriptor(window, "ethereum");
    Object.defineProperty(window, "ethereum", {
      configurable: true,
      writable: true,
      value: {
        async request({ method, params }: { method: string; params?: { data?: string }[] }) {
          switch (method) {
            case "eth_requestAccounts":
            case "eth_accounts":
              return [options.account ?? payer];
            case "eth_chainId":
              return options.chain ?? "0x64";
            case "eth_getCode":
              return "0x";
            case "eth_getTransactionCount":
              return "0x1";
            case "eth_call":
              // No batch of this order: nothing was bought.
              if (params?.[0]?.data?.startsWith("0xc81e25ab")) return "0x" + "0".repeat(384);
              return hex(params?.[0]?.data?.startsWith("0xdd62ed3e") ? options.allowance ?? 0n : total);
            case "eth_estimateGas":
              return "0xc350";
            case "eth_gasPrice":
              return "0xb2d05e00";
            case "eth_getBalance":
              return "0xde0b6b3a7640000";
            case "eth_sendTransaction":
              if (options.asks) return new Promise(() => {});
              throw new Error("No story sends a payment.");
            case "eth_getTransactionReceipt":
              if (!options.sent || options.sent === "pending") return null;
              return {
                status: options.sent === "mined" ? "0x1" : "0x0",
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

const unexpected = async (): Promise<never> => {
  throw new Error("This example does not use this part of the checkout.");
};

function HostOrder(props: { client: LiveCheckout }) {
  return (
    <main class="min-h-screen">
      <LiveOrder handle={handle} community={community} client={props.client} payer={payer}
        current={() => "fixture"} ready={fn()} leave={fn()} share={{ title: "Saturday studio session" }} />
    </main>
  );
}

function RecordedPurchase(props: { failFirstRead?: boolean; failVerification?: boolean }) {
  const funding = quote("preparing");
  let attempts = 0;
  return <HostOrder client={{
    clock: serverClock(),
    create: unexpected, reserve: unexpected, carryOn: unexpected, reserved: unexpected, paymentLink: unexpected, review: unexpected, progress: unexpected,
    status: async () => {
      if (props.failFirstRead && attempts++ === 0) throw new Error("Order unavailable");
      return { funding, view: sponsorReview(funding).view };
    },
    confirm: async (order, hash) => {
      if (order !== handle || hash !== purchase) return unexpected();
      if (props.failVerification) throw new CheckoutUnavailable(503);
      return { phase: "ready", tx: purchase, validUntilMs: Date.now() + 60_000 };
    },
  }} />;
}

/** An order nothing is recorded for yet. The service finds no payment. */
function openOrder(): LiveCheckout {
  const funding = quote("review");
  return {
    clock: serverClock(),
    create: unexpected, reserve: unexpected, carryOn: unexpected, reserved: unexpected, paymentLink: unexpected, review: unexpected, progress: unexpected,
    status: async () => ({ funding, view: sponsorReview(funding).view }),
    confirm: async () => ({ phase: "waiting" }),
  };
}

/** The payer's page. Only that wallet's session gets the order to sign. */
function OpenOrder() {
  const client = openOrder();
  return (
    <main class="min-h-screen">
      <LiveOrder handle={handle} community={community} payer={payer} title="Saturday studio session"
        client={{ ...client, review: async () => ({ handle, chainId: 100,
          funding: { ...(await client.status(handle, community)).funding, review: reviewTerms } }) }}
        current={() => "fixture"} leave={fn()} />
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
    <main class="min-h-screen">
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
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("6.08 xBZZ")).toBeVisible();
    await expect(canvas.getByText(/^\d+ \w+, \d\d:\d\d$/)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Sign in to pay" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: /^Pay/ })).toBeNull();
  },
};

type Canvas = ReturnType<typeof within>;
/** Pay can be pressed once the page knows who is connected. */
const pay = async (canvas: Canvas) => {
  await waitFor(() => expect(canvas.getByRole("button", { name: "Pay" })).toBeEnabled());
  await userEvent.click(canvas.getByRole("button", { name: "Pay" }));
};
async function expectDetails(canvas: Canvas) {
  await expect(await canvas.findByRole("link", { name: "View transaction" })).toHaveAttribute(
    "href", "https://gnosisscan.io/tx/" + purchase,
  );
  await expect(canvas.queryByRole("button", { name: /^(Pay|Approve)/ })).toBeNull();
}

export const ReadyToPay: StoryObj<typeof meta> = {
  beforeEach: walletFixture(),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await waitFor(() => expect(canvas.getByRole("button", { name: "Pay" })).toBeEnabled());
    await expect(canvas.getByText("Paid in xDAI")).toBeVisible();
    await expect(canvas.getByText("Saturday studio session")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Copy payment link" })).toBeNull();
  },
};

/** Title first, then the invitation for whoever pays. */
export const HostTitle: StoryObj<typeof meta> = {
  beforeEach: () => {
    const original = window.fetch;
    let invitation: { title: string; reservationPath: string } | undefined;
    window.fetch = async (input, init) => {
      const path = String(input);
      if (path === "/api/live/active") return Response.json({ active: null });
      if (path === "/api/live/reserved-setup") return Response.json({ setupId: null, invitation });
      if (path === "/api/live/setup") {
        const { title } = JSON.parse(String(init?.body)) as { title: string };
        invitation = { title, reservationPath: "/api/live/setup/reserve/" + invite };
        return Response.json({ reservationPath: invitation.reservationPath, setup: { id: "11111111-1111-4111-8111-111111111111", title } });
      }
      return original(input, init);
    };
    return () => { window.fetch = original; };
  },
  render: () => (
    <main class="min-h-dvh bg-background text-foreground md:p-8">
      <LiveBroadcastMount csrf={() => "fixture"} host={{ mossAddress: payer, livePaid: true }} onClose={fn()} />
    </main>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.type(await canvas.findByLabelText("Live title"), "Saturday studio session");
    await expect(canvas.getByRole("button", { name: "Continue to payment" })).toBeEnabled();
  },
};
export const HostInvites: StoryObj<typeof meta> = {
  ...HostTitle,
  play: async (context) => {
    await HostTitle.play!(context);
    const canvas = within(context.canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole("button", { name: "Continue to payment" }));
    await expect(await canvas.findByRole("button", { name: "Copy link" })).toBeEnabled();
    await expect(canvas.getByText("Saturday studio session")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /^(Pay|Approve)/ })).toBeNull();
  },
};

/** The host sees the price and sends the link. Only the payer can pay. */
export const HostSharesLink: StoryObj<typeof meta> = {
  render: () => <HostOrder client={openOrder()} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("6.08 xBZZ")).toBeVisible();
    await expect(canvas.getByText("Price held until")).toBeVisible();
    await expect(canvas.getByText("Saturday studio session")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Copy payment link" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: /^(Pay|Approve)/ })).toBeNull();
  },
};

/** The host's own browser has a Gnosis wallet, so the payer's page is one press away. */
const payHere = async (canvas: Canvas, route: string) => {
  await expect(await canvas.findByRole("link", { name: "Pay" })).toHaveAttribute("href", location.origin + "/" + route);
  await expect(canvas.queryByRole("button", { name: /^(Pay|Approve)/ })).toBeNull();
};
export const HostInvitesWithWallet: StoryObj<typeof meta> = {
  ...HostTitle,
  beforeEach: async () => {
    const wallet = await walletFixture()(), replies = (HostTitle.beforeEach as () => () => void)();
    return () => { replies(); wallet(); };
  },
  play: async (context) => {
    await HostTitle.play!(context);
    const canvas = within(context.canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole("button", { name: "Continue to payment" }));
    await payHere(canvas, inviteRoute);
    await expect(canvas.getByRole("button", { name: "Copy link" })).toBeEnabled();
  },
};
export const HostSharesLinkWithWallet: StoryObj<typeof meta> = {
  beforeEach: walletFixture(),
  render: () => <HostOrder client={openOrder()} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await payHere(canvas, "#/live-payment/" + handle);
    await expect(canvas.getByText("6.08 xBZZ")).toBeVisible();
    await expect(canvas.getByText("Open the link with a Gnosis wallet, or send it.")).toBeVisible();
    await expect(canvas.getByText(storageWarning)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Copy payment link" })).toBeEnabled();
  },
};

export const WrongNetwork: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ chain: "0x1" }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("Switch to Gnosis")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Pay" })).toBeNull();
    await expect(canvas.getByRole("button", { name: "Check again" })).toBeEnabled();
  },
};

export const WrongAccount: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ account: owner }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("Switch to the one you signed in with.")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Pay" })).toBeNull();
  },
};

export const ChangeApproval: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ allowance: 2n * 10n ** 16n }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await pay(canvas);
    await expect(await canvas.findByText("Your wallet allows 2.00 xBZZ now.")).toBeVisible();
    await expect(canvas.getByText(storageWarning)).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Approve 6.08 xBZZ" })).toBeEnabled();
  },
};

export const AllowAmount: StoryObj<typeof meta> = {
  beforeEach: walletFixture(),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await pay(canvas);
    await expect(await canvas.findByRole("button", { name: "Approve 6.08 xBZZ" })).toBeEnabled();
    await expect(canvas.getByText("1 of 2")).toBeVisible();
    await expect(canvas.getByText(storageWarning)).toBeVisible();
  },
};

export const PayStep: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ allowance: total }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await pay(canvas);
    await expect(await canvas.findByRole("button", { name: "Pay 6.08 xBZZ" })).toBeEnabled();
    await expect(canvas.getByText("2 of 2")).toBeVisible();
    await expect(canvas.getByText(storageWarning)).toBeVisible();
  },
};

export const ConfirmInWallet: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ allowance: total, asks: true }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await pay(canvas);
    await userEvent.click(await canvas.findByRole("button", { name: "Pay 6.08 xBZZ" }));
    await expect(await canvas.findByText("Confirm in your wallet")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /^Pay/ })).toBeNull();
  },
};

export const VerifyPurchase: StoryObj<typeof meta> = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("You can go live now.")).toBeVisible();
    await expectDetails(canvas);
    await expect(canvas.getByRole("button", { name: "Open camera" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Copy payment link" })).toBeNull();
  },
};

export const RetryOrder: StoryObj<typeof meta> = {
  args: { failFirstRead: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Couldn’t load this payment");
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(await canvas.findByText("You can go live now.")).toBeVisible();
    await expect(canvas.queryByRole("alert")).toBeNull();
  },
};

/** After five failed reads the page says so, and still looks every minute. */
export const VerificationFailed: StoryObj<typeof meta> = {
  args: { failVerification: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    // Coming back to the page asks at once, so the story need not wait.
    for (let turn = 0; turn < 8 && !canvas.queryByRole("alert"); turn++) {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Couldn’t check the storage");
    await expect(canvas.getByRole("button", { name: "Check again" })).toBeEnabled();
    await expectDetails(canvas);
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
  },
};

export const SubmittedAfterReload: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ sent: "pending" }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expectDetails(canvas);
    await expect(canvas.getByText("Checking your payment")).toBeVisible();
  },
};

export const MinedReceipt: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ sent: "mined" }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expectDetails(canvas);
    await expect(await canvas.findByText("Checking your payment")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Open camera" })).toBeNull();
  },
};

export const RevertedReceipt: StoryObj<typeof meta> = {
  beforeEach: walletFixture({ sent: "reverted" }),
  render: () => <OpenOrder />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText(
      /^Ask the host for a new link after \d\d:\d\d\.$/, {}, { timeout: 5000 },
    )).toBeVisible();
    await expectDetails(canvas);
    await expect(canvas.getByRole("button", { name: "Done" })).toBeEnabled();
  },
};

export const ReserveWaitingForPriceUpdate: StoryObj<typeof meta> = {
  beforeEach: () => {
    const previousHref = location.href;
    const originalFetch = window.fetch;
    history.replaceState(null, "", location.pathname + location.search + inviteRoute);
    window.fetch = async (input, init) => {
      if (input === "/api/live/payer/live-invite/" + invite + "/continue") return Response.json({}, { status: 404 });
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
    <main class="min-h-screen">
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
    const canvas = within(canvasElement.ownerDocument.body);
    const reserve = await canvas.findByRole("button", { name: "Reserve" });
    await userEvent.click(reserve);
    await expect(await canvas.findByText("Getting the price")).toBeVisible();
    await expect(canvas.getByText("Nothing is reserved yet.")).toBeVisible();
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
    <main class="min-h-screen">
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
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("This storage ends too soon")).toBeVisible();
    await expectDetails(canvas);
    await expect(canvas.getByRole("button", { name: "Done" })).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: "Sign in" })).toBeNull();
  },
};

export const PaidSignedOut: StoryObj<typeof meta> = {
  beforeEach: () => {
    const original = window.fetch;
    const funding = quote("preparing");
    window.fetch = async (input, init) => {
      if (input === "/api/public/live-payment/" + handle) return Response.json({ funding });
      return original(input, init);
    };
    return () => { window.fetch = original; };
  },
  render: () => (
    <main class="min-h-screen">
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
    const canvas = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("Paid")).toBeVisible();
    await expectDetails(canvas);
    await expect(canvas.getByText("Sign in to check the storage.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Sign in" })).toBeEnabled();
  },
};
