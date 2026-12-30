import type { Meta, StoryObj } from "storybook-solidjs-vite";
import type { JSX } from "@solidjs/web";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { TokenETH } from "../../design-system.ts";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import { AuctionList, BidSheet, BuyName, BuyingSheet, NameAuction, NamesForSale, NewAuction, type NameForSale } from "./name-store.tsx";
import { inArabic } from "../../../test/story-language.ts";
import { nameDay, nameText } from "./names-locale.ts";
import { daysLeft, endsIn, storeText as t, storeValue } from "./name-store-locale.ts";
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
      "Paper Names/Store. Later, after free names work. Made-up prices; no wallet, contract or payment runs here." } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const names = (): readonly NameForSale[] => [
  { name: "dj.harbor", price: "$250" },
  { name: "echo.harbor", price: "$120", detail: t("auctionLeft", { remaining: daysLeft(2) }) },
  { name: "radio.harbor", price: "$90" },
  { name: "tide.lights", price: "$60" },
];
const walletRefund = { wallet: "0x1234…ABCD", total: "$260.00" } as const;
const renewal = (price = "$25") => [t("renewal"), t("annual", { price })] as const;
const paidIn = () => [nameText("paidIn"), storeValue("$USDm")] as const;
const endDate = (day = 30) => [t("ended"), nameDay(Date.UTC(2026, 11, day))] as const;
const expires = (day = 28) => [nameText("expires"), nameDay(Date.UTC(2027, 11, day))] as const;
const insufficient = () => ({ label: t("insufficientToken", { token: "$USDm" }), detail: t("yourBalance", { amount: "$60" }) });
const outbidTerms = () => [t("outbidCondition"), t("refundMayNeedCollection")] as const;
const image = (src: string) => <img src={src} alt="" class="size-full" />;
const tokens = () => [
  { symbol: "$USDm", amount: "25", worth: "$25.00", enough: true, icon: image(usdm) },
  { symbol: "$ETH", amount: "0.0164", worth: "$25.00", enough: false, icon: <TokenETH class="size-full" /> },
  { symbol: "$HARBOR", note: t("discount", { rate: "10%" }), amount: "22M", worth: "$22.50", enough: true, icon: image(harborCoin) },
];

function Buy(props: { name: string }) {
  const [token, setToken] = createSignal("$USDm");
  return (
    <NamesPage title={props.name} onBack={() => {}}>
      <BuyName facts={[expires(), renewal()]} tokens={tokens()} chosen={token()} onChoose={setToken} onBuy={() => {}} />
    </NamesPage>
  );
}

function Highest(props: { bidding?: boolean; outbid?: boolean }) {
  const start = untrack(() => ({ bidding: props.bidding ?? false, outbid: props.outbid }));
  const [open, setOpen] = createSignal(start.bidding);
  const [top, setTop] = createSignal(start.outbid ? 140 : 120);
  const [bids, setBids] = createSignal(start.outbid ? 11 : 9);
  const [outbid, setOutbid] = createSignal(start.outbid ? t("returnedToWallet", { amount: "$130" }) : undefined);
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount={"$" + top()} caption={t("highestBid")} outbid={outbid()} action="Bid" onAction={() => setOpen(true)}
        facts={[[t("bids"), String(bids())], [t("endsIn"), endsIn(start.outbid ? 1 : 2, "day")], outbidTerms(), renewal(), paidIn()]} />
      <BidSheet open={open()} name="echo.harbor" least={top() + 5} most={412.4} available="$412.40" onClose={() => setOpen(false)}
        onBid={(amount) => { setTop(Number(amount)); setBids((count) => count + 1); setOutbid(undefined); setOpen(false); }} />
    </NamesPage>
  );
}

function Store() {
  const [open, setOpen] = createSignal<string | null>(null);
  return <>{open() === null
    ? <NamesPage title={t("names")} onBack={() => {}}>
        <NamesForSale names={names()} onOpen={setOpen} />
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
      <BuyName facts={[expires(), renewal("$1,000")]} chosen="$USDm" onChoose={() => {}} onBuy={() => {}}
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
      <NameAuction amount="$340" caption={t("priceNow")} action="Buy" onAction={() => {}}
        facts={dropFacts()} />
    </NamesPage>
  ),
};
const dropFacts = () => [[t("inTwoHours"), storeValue("$300")], [t("lowestPrice"), storeValue("$20")], [t("tooLateCondition"), t("checkPurchase")], renewal(), paidIn()] as const;
function Dropping(props: { phase: "waiting" | "done" | "late" | "failed" }) {
  const [open, setOpen] = createSignal(true);
  const [phase, setPhase] = createSignal(untrack(() => props.phase));
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount="$340" caption={t("priceNow")} action="Buy" facts={dropFacts()} onAction={() => { setPhase("waiting"); setOpen(true); }} />
      <BuyingSheet open={open()} name="echo.harbor" phase={phase()} onRetry={() => setPhase("waiting")} onClose={() => setOpen(false)} />
    </NamesPage>
  );
}
const phone = { value: "phone", isRotated: false };
export const Buying: Story = { name: "Buying: waiting", globals: { viewport: phone }, render: () => <Dropping phase="waiting" /> };
export const Bought: Story = { name: "Buying: done", globals: { viewport: phone }, render: () => <Dropping phase="done" /> };
export const TooLate: Story = { name: "Buying: somebody was faster", globals: { viewport: phone }, render: () => <Dropping phase="late" /> };
export const NotBought: Story = { name: "Buying: failed", globals: { viewport: phone }, render: () => <Dropping phase="failed" /> };

function Ended(props: { amount: string; caption: string; facts: readonly (readonly [string, string])[]; result?: { label: string; detail: string }; won?: boolean }) {
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount={props.amount} caption={props.caption} facts={props.facts} result={props.result}
        action={props.won ? "Handles" : undefined} onAction={() => {}} />
    </NamesPage>
  );
}
export const Won: Story = { name: "Auction ended: you won", globals: { viewport: phone }, render: () => (
  <Ended won amount="$160" caption={t("won")} facts={[[t("bids"), "14"], expires(30), renewal(), paidIn()]} />) };
export const Lost: Story = { name: "Auction ended: somebody else won", globals: { viewport: phone }, render: () => (
  <Ended amount="$160" caption={t("sold")} result={{ label: t("outbid"), detail: t("returnedToWallet", { amount: "$140" }) }} facts={[[t("bids"), "14"], endDate()]} />) };
export const NotSold: Story = { name: "Auction ended: not sold", globals: { viewport: phone }, render: () => (
  <Ended amount="$20" caption={t("unsold")} facts={[endDate()]} />) };
export const Stopped: Story = { name: "Auction ended: cancelled", globals: { viewport: phone }, render: () => (
  <Ended amount="$140" caption={t("cancelled")} result={{ label: t("bidReturned"), detail: t("returnedToWallet", { amount: "$140" }) }} facts={[[t("bids"), "11"], endDate()]} />) };
export const DropNotEnough: Story = { name: "Auction: not enough money", globals: { viewport: phone }, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$340" caption={t("priceNow")} action="Buy" disabled facts={dropFacts()} result={insufficient()} />
  </NamesPage>) };
export const LastMinutes: Story = { name: "Auction: last minutes", globals: { viewport: phone }, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption={t("highestBid")} action="Bid"
      facts={[[t("bids"), "11"], [t("endsIn"), endsIn(8, "minute")], [t("afterBid"), t("tenMinutesLeft")], outbidTerms(), renewal(), paidIn()]} />
  </NamesPage>) };
export const GetName: Story = { name: "Auction ended: get your name", globals: { viewport: phone }, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption={t("won")} action="Get name" facts={[[t("getBy"), nameDay(Date.UTC(2027, 0, 7))], [t("afterThat"), t("checkRefund")], renewal(), paidIn()]} />
  </NamesPage>) };
export const NotCollected: Story = { name: "Auction ended: winner gets a refund", globals: { viewport: phone }, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption={t("unsold")} action="Get refund" facts={[paidIn(), endDate(31)]} />
  </NamesPage>) };
export const RefundInList: Story = { name: "Names for sale: refund to collect", globals: { viewport: phone }, render: () => (
  <NamesPage title={t("names")} onBack={() => {}}><NamesForSale names={names()} refund={walletRefund} onOpen={() => {}} /></NamesPage>) };
export const BidTooHigh: Story = { name: "Auction: not enough for a bid", globals: { viewport: phone }, render: () => (
  <NamesPage title="echo.harbor" onBack={() => {}}>
    <NameAuction amount="$140" caption={t("highestBid")} action="Bid" disabled result={insufficient()}
      facts={[[t("bids"), "11"], [t("endsIn"), endsIn(1, "day")], outbidTerms(), renewal(), paidIn()]} />
  </NamesPage>) };
function PendingRefund() {
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount="$140" caption={t("highestBid")} refund={walletRefund} action="Bid"
        facts={[[t("bids"), "11"], [t("endsIn"), endsIn(1, "day")], renewal(), paidIn()]} />
    </NamesPage>
  );
}
export const RefundWaiting: Story = { name: "Auction: outbid, refund to collect", globals: { viewport: phone }, render: () => <PendingRefund />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole("button", { name: "Collect all pending refunds for wallet 0x1234…ABCD, totaling $260.00" })).toBeEnabled();
  } };
export const Sealed: Story = {
  name: "Auction: sealed bids",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount={t("bidCount", { count: "9" })} caption={t("hiddenUntil", { date: nameDay(Date.UTC(2026, 11, 30), false) })} action="Bid" onAction={() => {}}
        facts={[[t("lowestBid"), storeValue("$20")], [t("endsIn"), endsIn(2, "day")], [t("ifLost"), t("checkRefund")], renewal(), paidIn()]} />
    </NamesPage>
  ),
};
const USERNAMES = "usernames" as ManagementSection;
export const StartAuction: Story = {
  name: "For the moderator: new auction",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <Manage title={t("newAuction")}><NewAuction tld="harbor" label="echo" onStart={() => {}} /></Manage>
  ),
};
function Manage(props: { title: string; children: JSX.Element }) {
  return (
    <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" active={USERNAMES} title={props.title}
      groups={[{ label: t("community"), items: [{ id: USERNAMES, label: t("usernames") }] }]}
      onSection={() => {}} onBack={() => {}} onExit={() => {}}>{props.children}</ManagementShell>
  );
}
export const StartDropping: Story = { name: "For the moderator: new auction, price drops", globals: { viewport: phone }, render: () => (
  <Manage title={t("newAuction")}><NewAuction kind="drops" tld="harbor" label="echo" onStart={() => {}} /></Manage>) };
export const OnlyDropping: Story = { name: "For the moderator: only the price can drop", globals: { viewport: phone }, render: () => (
  <Manage title={t("newAuction")}><NewAuction kind="drops" kinds={["drops"]} tld="harbor" label="echo" onStart={() => {}} /></Manage>) };
export const TakenName: Story = { name: "For the moderator: the name is taken", globals: { viewport: phone }, render: () => (
  <Manage title={t("newAuction")}><NewAuction kind="drops" kinds={["drops"]} tld="harbor" label="nightowls" problem={nameText("markTaken")} onStart={() => {}} /></Manage>) };
export const Auctions: Story = { name: "For the moderator: auctions", globals: { viewport: phone }, render: () => (
  <Manage title={t("auctions")}><AuctionList onOpen={() => {}} onAdd={() => {}} auctions={[
    { name: "echo.harbor", price: "$340", detail: t("dropsLeft", { remaining: daysLeft(2) }) },
    { name: "wave.harbor", price: "$120", detail: t("highestLeft", { remaining: daysLeft(5) }) },
    { name: "salt.harbor", price: "$20", detail: t("unsold") },
  ]} /></Manage>) };
export const OwnAuction: Story = { name: "For the moderator: one auction", globals: { viewport: phone }, render: () => (
  <Manage title="echo.harbor"><NameAuction amount="$340" caption={t("priceNow")} action="Cancel auction" onAction={() => {}}
    facts={[[t("lowestPrice"), storeValue("$20")], [t("endsIn"), endsIn(2, "day")], renewal(), paidIn()]} /></Manage>) };

const arabic = { globals: { viewport: phone, locale: "ar", direction: "rtl" }, beforeEach: inArabic } as const;
export const ArabicStore: Story = { ...arabic, name: "Arabic: names for sale", render: () => <Store /> };
export const ArabicRefund: Story = { ...arabic, name: "Arabic: refund with no listings", render: () => (
  <NamesPage title={t("names")} onBack={() => {}}><NamesForSale names={[]} refund={walletRefund} onOpen={() => {}} /></NamesPage>) };
export const ArabicRefundWaiting: Story = { ...arabic, name: "Arabic: wallet refund on an auction", render: () => <PendingRefund /> };
export const ArabicBid: Story = { ...arabic, name: "Arabic: placing a bid", render: () => <Highest bidding /> };
export const ArabicOutbid: Story = { ...arabic, name: "Arabic: outbid", render: () => <Highest outbid /> };
export const ArabicBuy: Story = { ...arabic, name: "Arabic: buying a name", render: () => <Buy name="tidal.harbor" /> };
export const ArabicAuction: Story = { ...arabic, name: "Arabic: new auction", render: () => (
  <Manage title={t("newAuction")}><NewAuction kind="drops" tld="harbor" label="echo" onStart={() => {}} /></Manage>) };
