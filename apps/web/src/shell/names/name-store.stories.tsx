import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { TokenETH } from "../../design-system.ts";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import { BidSheet, BuyName, NameAuction, NamesForSale, NewAuction, type NameForSale } from "./name-store.tsx";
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

const NAMES: Record<string, readonly NameForSale[]> = {
  harbor: [
    { name: "dj.harbor", price: "250 USDm" },
    { name: "echo.harbor", price: "120 USDm", detail: "Auction, 2 days left" },
    { name: "radio.harbor", price: "90 USDm" },
  ],
  lights: [{ name: "tide.lights", price: "60 USDm" }],
};
const RENEWAL = ["Renewal", "0.10 USDm a year"] as const;
const image = (src: string) => <img src={src} alt="" class="size-full" />;
const tokens = () => [
  { symbol: "USDm", name: "MegaUSD", amount: "25", worth: "$25.00", enough: true, icon: image(usdm) },
  { symbol: "ETH", name: "Ether", amount: "0.0164", worth: "$51.20", enough: false, icon: <TokenETH class="size-full" /> },
  { symbol: "HARBOR", name: "Harbor Lights", amount: "400,000", worth: "$0.42", enough: true, icon: image(harborCoin) },
];

function Buy(props: { name: string }) {
  const [token, setToken] = createSignal("USDm");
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
  const [outbid, setOutbid] = createSignal(start.outbid ? "130 USDm is back in your wallet" : undefined);
  return (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount={top() + " USDm"} caption="Highest bid" outbid={outbid()} action="Bid" onAction={() => setOpen(true)}
        facts={[["Bids", String(bids())], ["Ends in", start.outbid ? "1 day" : "2 days"], ["If you’re outbid", "Money back right away"], RENEWAL]} />
      <BidSheet open={open()} name="echo.harbor" least={top() + 5} available="412.40 USDm" onClose={() => setOpen(false)}
        onBid={(amount) => { setTop(Number(amount)); setBids((count) => count + 1); setOutbid(undefined); setOpen(false); }} />
    </NamesPage>
  );
}

function Store() {
  const [tld, setTld] = createSignal("harbor");
  const [open, setOpen] = createSignal<string | null>(null);
  return <>{open() === null
    ? <NamesPage title="Names" onBack={() => {}}>
        <NamesForSale tld={tld()} tlds={["harbor", "lights"]} names={NAMES[tld()]!} onTld={setTld} onOpen={setOpen} />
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
      <NameAuction amount="340 USDm" caption="Price now" action="Buy" onAction={() => {}}
        facts={[["In 2 hours", "300 USDm"], ["Lowest price", "20 USDm"], ["If you’re too late", "You pay nothing"], RENEWAL]} />
    </NamesPage>
  ),
};
export const Sealed: Story = {
  name: "Auction: sealed bids",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <NamesPage title="echo.harbor" onBack={() => {}}>
      <NameAuction amount="9 bids" caption="Hidden until 30 Dec" action="Bid" onAction={() => {}}
        facts={[["Lowest bid", "20 USDm"], ["Ends in", "2 days"], ["If you lose", "Money back on 30 Dec"], RENEWAL]} />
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
