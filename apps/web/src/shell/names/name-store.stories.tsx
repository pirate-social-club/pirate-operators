import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { JSX } from "@solidjs/web";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { TokenETH } from "../../design-system.ts";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import { AuctionList, BidSheet, BuyName, BuyingSheet, NameAuction, NamesForSale, NewAuction, type NameForSale } from "./name-store.tsx";
import { NamesPage } from "./names-parts.tsx";
import harborCoin from "./pictures/harbor-coin.svg";
import usdm from "./pictures/usdm.svg";

const meta = {
  title: "Community/Flows/Selling names (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    viewport: { options: { phone: { name: "Phone", styles: { width: "390px", height: "844px" } } } },
    docs: { description: { component:
      "Paper Names/Store. Later, after free names work. Made-up prices; no wallet, contract or payment runs here. Every auction says when the money comes back." } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const NAMES: readonly NameForSale[] = [
  { name: "dj.harbor", price: "$250" },
  { name: "echo.harbor", price: "$120", detail: "Auction, 2 days left" },
  { name: "radio.harbor", price: "$90" },
  { name: "tide.lights", price: "$60" },
];
const RENEWAL = ["Renewal", "$25 per year"] as const;
const PAID_IN = ["Paid in", "$USDm"] as const;
const image = (src: string) => <img src={src} alt="" class="size-full" />;
const tokens = () => [
  { symbol: "$USDm", amount: "25", worth: "$25.00", enough: true, icon: image(usdm) },
  { symbol: "$ETH", amount: "0.0164", worth: "$25.00", enough: false, icon: <TokenETH class="size-full" /> },
  { symbol: "$HARBOR", note: "10% off", amount: "22M", worth: "$22.50", enough: true, icon: image(harborCoin) },
];

function Buy(props: { name: string }) {
  const [token, setToken] = createSignal("$USDm");
  return (
    <NamesPage title={props.name} onBack={() => {}}>
      <BuyName facts={[["Expires", "28 Dec 2027"], RENEWAL]} tokens={tokens()} chosen={token()} onChoose={setToken} onBuy={() => {}} />
    </NamesPage>
  );
}

function Highest(props: { bidding?: boolean; outbid?: boolean }) {
  const start = untrack(() => ({ bidding: props.bidding ?? false, outbid: props.outbid }));
  const [open, setOpen] = createSignal(start.bidding);
  const [top, setTop] = createSignal(start.outbid ? 140 : 120);
  const [bids, setBids] = createSignal(start.outbid ? 11 : 9);
  const [outbid, setOutbid] = createSignal(start.outbid ? "$130 is back in your wallet" : undefined);
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount={"$" + top()} caption="Highest bid" outbid={outbid()} action="Bid" onAction={() => setOpen(true)}
        facts={[["Bids", String(bids())], ["Ends in", start.outbid ? "1 day" : "2 days"], ["If you’re outbid", "Money back right away"], RENEWAL, PAID_IN]} />
      <BidSheet open={open()} name="echo.harbor" least={top() + 5} most={412.4} available="$412.40" onClose={() => setOpen(false)}
        onBid={(amount) => { setTop(Number(amount)); setBids((count) => count + 1); setOutbid(undefined); setOpen(false); }} />
    </NamesPage>
  );
}

function Store() {
  const [open, setOpen] = createSignal<string | null>(null);
  return <>{open() === null
    ? <NamesPage title="Names" onBack={() => {}}>
        <NamesForSale names={NAMES} onOpen={setOpen} />
      </NamesPage>
    : open() === "echo.harbor" ? <Highest /> : <Buy name={open()!} />}</>;
}

export const ForSale: Story = { name: "Names for sale", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Store /> };
export const BuyAName: Story = {
  name: "Buying a name",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Buy name="tidal.harbor" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("radio", { name: /ETH/u })).toBeDisabled();
    await expect(page.getByText("Not enough")).toBeVisible();
  },
};
export const NotEnough: Story = {
  name: "Buying a name: not enough money",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <NamesPage title="a.harbor" onBack={() => {}}>
      <BuyName facts={[["Expires", "28 Dec 2027"], ["Renewal", "$1,000 per year"]]} chosen="$USDm" onChoose={() => {}} onBuy={() => {}}
        tokens={[{ symbol: "$USDm", amount: "500", worth: "$500.00", enough: false, icon: image(usdm) }]} />
    </NamesPage>
  ),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole("button", { name: "Buy" })).toBeDisabled();
  },
};
export const HighestBid: Story = { name: "Auction: highest bid wins", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Highest /> };
export const Bidding: Story = {
  name: "Auction: placing a bid",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Highest bidding />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const field = await page.findByRole("textbox", { name: "Amount, USDm" });
    const sheet = within(page.getByRole("dialog"));
    await userEvent.type(field, "124");
    await expect(sheet.getByRole("button", { name: "Bid" })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, "413");
    await expect(sheet.getByRole("button", { name: "Bid" })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, "130");
    await expect(sheet.getByRole("button", { name: "Bid" })).toBeEnabled();
  },
};
export const Outbid: Story = { name: "Auction: outbid", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Highest outbid /> };
export const PriceDrops: Story = {
  name: "Auction: price drops until sold",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount="$340" caption="Price now" action="Buy" onAction={() => {}}
        facts={[["In 2 hours", "$300"], ["Lowest price", "$20"], ["If you’re too late", "You pay nothing"], RENEWAL, PAID_IN]} />
    </NamesPage>
  ),
};
const DROP_FACTS = [["In 2 hours", "$300"], ["Lowest price", "$20"], ["If you’re too late", "You pay nothing"], RENEWAL, PAID_IN] as const;
function Dropping(props: { phase: "waiting" | "done" | "late" | "failed" }) {
  const [open, setOpen] = createSignal(true);
  const [phase, setPhase] = createSignal(untrack(() => props.phase));
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount="$340" caption="Price now" action="Buy" facts={DROP_FACTS} onAction={() => { setPhase("waiting"); setOpen(true); }} />
      <BuyingSheet open={open()} name="echo.harbor" phase={phase()} onRetry={() => setPhase("waiting")} onClose={() => setOpen(false)} />
    </NamesPage>
  );
}
const phone = { viewport: { value: "phone", isRotated: false } };
export const Buying: Story = { name: "Buying: waiting", globals: phone, render: () => <Dropping phase="waiting" /> };
export const Bought: Story = { name: "Buying: done", globals: phone, render: () => <Dropping phase="done" /> };
export const TooLate: Story = { name: "Buying: somebody was faster", globals: phone, render: () => <Dropping phase="late" /> };
export const NotBought: Story = { name: "Buying: failed", globals: phone, render: () => <Dropping phase="failed" /> };

function Ended(props: { amount: string; caption: string; facts: readonly (readonly [string, string])[]; result?: { label: string; detail: string }; won?: boolean }) {
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount={props.amount} caption={props.caption} facts={props.facts} result={props.result}
        action={props.won ? "Handles" : undefined} onAction={() => {}} />
    </NamesPage>
  );
}
export const Won: Story = { name: "Auction ended: you won", globals: phone, render: () => (
  <Ended won amount="$160" caption="You won" facts={[["Bids", "14"], ["Expires", "30 Dec 2027"], RENEWAL, PAID_IN]} />) };
export const Lost: Story = { name: "Auction ended: somebody else won", globals: phone, render: () => (
  <Ended amount="$160" caption="Sold" result={{ label: "You were outbid", detail: "$140 is back in your wallet" }} facts={[["Bids", "14"], ["Ended", "30 Dec 2026"]]} />) };
export const NotSold: Story = { name: "Auction ended: not sold", globals: phone, render: () => (
  <Ended amount="$20" caption="Not sold" facts={[["Ended", "30 Dec 2026"]]} />) };
export const Stopped: Story = { name: "Auction ended: cancelled", globals: phone, render: () => (
  <Ended amount="$140" caption="Cancelled" result={{ label: "Your bid came back", detail: "$140 is back in your wallet" }} facts={[["Bids", "11"], ["Ended", "30 Dec 2026"]]} />) };
export const DropNotEnough: Story = { name: "Auction: not enough money", globals: phone, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$340" caption="Price now" action="Buy" disabled facts={DROP_FACTS} result={{ label: "Not enough $USDm", detail: "You have $60" }} />
  </NamesPage>) };
export const LastMinutes: Story = { name: "Auction: last minutes", globals: phone, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption="Highest bid" action="Bid"
      facts={[["Bids", "11"], ["Ends in", "8 minutes"], ["After a new bid", "10 minutes left"], ["If you’re outbid", "Money back right away"], RENEWAL, PAID_IN]} />
  </NamesPage>) };
export const GetName: Story = { name: "Auction ended: get your name", globals: phone, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption="You won" action="Get name" facts={[["Get it by", "7 Jan 2027"], ["After that", "Money back"], RENEWAL, PAID_IN]} />
  </NamesPage>) };
export const NotCollected: Story = { name: "Auction ended: winner gets a refund", globals: phone, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption="Not sold" action="Get refund" facts={[PAID_IN, ["Ended", "31 Dec 2026"]]} />
  </NamesPage>) };
export const RefundInList: Story = { name: "Names for sale: refund to collect", globals: phone, render: () => (
  <NamesPage title="Names" onBack={() => {}}><NamesForSale names={NAMES} refund="$130" onOpen={() => {}} /></NamesPage>) };
export const BidTooHigh: Story = { name: "Auction: not enough for a bid", globals: phone, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption="Highest bid" action="Bid" disabled result={{ label: "Not enough $USDm", detail: "You have $60" }}
      facts={[["Bids", "11"], ["Ends in", "1 day"], ["If you’re outbid", "Money back right away"], RENEWAL, PAID_IN]} />
  </NamesPage>) };
export const RefundWaiting: Story = { name: "Auction: outbid, refund to collect", globals: phone, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption="Highest bid" refund="$130" action="Bid"
      facts={[["Bids", "11"], ["Ends in", "1 day"], RENEWAL, PAID_IN]} />
  </NamesPage>),
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole("button", { name: "Collect" })).toBeEnabled();
  } };
export const Sealed: Story = {
  name: "Auction: sealed bids",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount="9 bids" caption="Hidden until 30 Dec" action="Bid" onAction={() => {}}
        facts={[["Lowest bid", "$20"], ["Ends in", "2 days"], ["If you lose", "Money back on 30 Dec"], RENEWAL, PAID_IN]} />
    </NamesPage>
  ),
};
const USERNAMES = "usernames" as ManagementSection;
export const StartAuction: Story = {
  name: "For the moderator: new auction",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" active={USERNAMES} title="New auction"
      groups={[{ label: "Community", items: [{ id: USERNAMES, label: "Usernames" }] }]}
      onSection={() => {}} onBack={() => {}} onExit={() => {}}>
      <NewAuction tld="harbor" label="echo" onStart={() => {}} />
    </ManagementShell>
  ),
};
function Manage(props: { title: string; children: JSX.Element }) {
  return (
    <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" active={USERNAMES} title={props.title}
      groups={[{ label: "Community", items: [{ id: USERNAMES, label: "Usernames" }] }]}
      onSection={() => {}} onBack={() => {}} onExit={() => {}}>{props.children}</ManagementShell>
  );
}
export const StartDropping: Story = { name: "For the moderator: new auction, price drops", globals: phone, render: () => (
  <Manage title="New auction"><NewAuction kind="drops" tld="harbor" label="echo" onStart={() => {}} /></Manage>) };
export const OnlyDropping: Story = { name: "For the moderator: only the price can drop", globals: phone, render: () => (
  <Manage title="New auction"><NewAuction kind="drops" kinds={["drops"]} tld="harbor" label="echo" onStart={() => {}} /></Manage>) };
export const TakenName: Story = { name: "For the moderator: the name is taken", globals: phone, render: () => (
  <Manage title="New auction"><NewAuction kind="drops" kinds={["drops"]} tld="harbor" label="nightowls" problem="Taken" onStart={() => {}} /></Manage>) };
export const Auctions: Story = { name: "For the moderator: auctions", globals: phone, render: () => (
  <Manage title="Auctions"><AuctionList onOpen={() => {}} onAdd={() => {}} auctions={[
    { name: "echo.harbor", price: "$340", detail: "Price drops, 2 days left" },
    { name: "wave.harbor", price: "$120", detail: "Highest bid, 5 days left" },
    { name: "salt.harbor", price: "$20", detail: "Not sold" },
  ]} /></Manage>) };
export const OwnAuction: Story = { name: "For the moderator: one auction", globals: phone, render: () => (
  <Manage title="echo.harbor"><NameAuction amount="$340" caption="Price now" action="Cancel auction" onAction={() => {}}
    facts={[["Lowest price", "$20"], ["Ends in", "2 days"], RENEWAL, PAID_IN]} /></Manage>) };
