import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import {
  GiftNamePage, NoTld, PremiumNamesPage, PricePage, RecordsPage, ReservedNamesPage, TldList, TldPage, type TldRecord,
} from "./manage-names.tsx";
import { findPerson } from "./names-story-people.ts";
import { priceRange, type LengthPrices, type PremiumName, type UsernameTld } from "./names-model.ts";

const meta = {
  title: "Community/Flows/Usernames in Manage (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    viewport: { options: { phone: { name: "Phone", styles: { width: "390px", height: "844px" } } } },
    docs: { description: { component:
      "Paper Names/Manage. For after v1. Made-up names and prices; nothing is saved, and the app does not have these pages." } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// The app's own list gets this entry when the pages are built.
const USERNAMES = "usernames" as ManagementSection;
const GROUPS = [
  { label: "Community", items: [
    { id: "profile", label: "Profile" }, { id: "address", label: "Address" },
    { id: USERNAMES, label: "Usernames" }, { id: "links", label: "Links" }, { id: "rewards", label: "Rewards" },
  ] },
] as const;
const TLDS: readonly UsernameTld[] = [
  { name: "harbor", state: "working", claimed: 128 },
  { name: "lights", state: "confirming", claimed: 0 },
];
const PRICES: LengthPrices = [
  { first: "0" }, { first: "5" }, { first: "5" }, { first: "25" }, { first: "25" },
  { first: "50", after: "100" }, { first: "100", after: "200" }, { first: "500", after: "1,000" },
];
const PREMIUM: readonly PremiumName[] = [
  { label: "dj", price: { first: "250" } }, { label: "radio", price: { first: "90", after: "180" } },
];
const records = (wrong: boolean): readonly TldRecord[] => [
  { type: "TXT", value: "verify=8c4a…6ef2", state: "ok" },
  { type: "GLUE4", value: wrong ? "ns1.lights. 198.51.100.4" : "ns1.lights. 203.0.113.7", state: wrong ? "wrong" : "ok" },
  { type: "DS", value: "41712 13 2 5d21…dcc8", state: "ok" },
];

type Page = "list" | "tld" | "price" | "premium" | "reserved" | "gift" | "records";
const TITLES: Partial<Record<Page, string>> = {
  price: "Price", premium: "Premium names", reserved: "Reserved names", gift: "Gift a name", records: "Handshake records",
};

/** Works like the finished pages, and forgets everything on reload. */
function Manage(props: {
  page?: Page; tld?: string; tlds?: readonly UsernameTld[]; prices?: LengthPrices;
  adding?: PremiumName; editing?: number; coin?: false; gift?: { label: string; to: string }; auctions?: number;
}) {
  const start = untrack(() => ({ page: props.page ?? "list", tld: props.tld ?? "harbor",
    tlds: props.tlds ?? TLDS, prices: props.prices ?? PRICES }));
  const [page, setPage] = createSignal<Page>(start.page);
  const [open, setOpen] = createSignal(start.tld);
  const [tlds, setTlds] = createSignal(start.tlds);
  const [prices, setPrices] = createSignal(start.prices);
  const [percents, setPercents] = createSignal({ discount: "10", royalty: "5" });
  const [premium, setPremium] = createSignal(PREMIUM);
  const [reserved, setReserved] = createSignal<readonly string[]>(["support", "admin"]);
  const tld = () => tlds().find((item) => item.name === open());
  const back = () => setPage((now) => (now === "tld" || now === "list" ? "list" : "tld"));
  return (
    <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" groups={GROUPS} active={USERNAMES}
      title={page() === "list" ? undefined : TITLES[page()] ?? "." + open()}
      onSection={() => setPage("list")} onBack={back} onExit={() => {}}>
      {tlds().length === 0 ? <NoTld onAdd={() => {}} />
        : page() === "list" ? <TldList tlds={tlds()} onAdd={() => {}} onOpen={(name) => { setOpen(name); setPage("tld"); }} />
        : page() === "price" ? <PricePage prices={prices()} editing={props.editing}
            coin={props.coin === false ? undefined : "$HARBOR"} percents={percents()}
            onSave={(next, fees) => { setPrices(next); setPercents(fees); setPage("tld"); }} />
        : page() === "gift" ? <GiftNamePage find={findPerson} tld={open()} label={props.gift?.label} to={props.gift?.to} onGift={() => setPage("tld")}
            after={(label) => { const price = premium().find((one) => one.label === label)?.price ?? prices()[Math.max(0, 8 - [...label].length)]; return label && price ? price.after ?? price.first : undefined; }} />
        : page() === "premium" ? <PremiumNamesPage tld={open()} names={premium()} adding={props.adding}
            onSave={(names) => { setPremium(names); setPage("tld"); }} />
        : page() === "reserved" ? <ReservedNamesPage tld={open()} own="club" names={reserved()} onChange={setReserved} />
        : page() === "records" ? <RecordsPage records={records(tld()?.state === "not-working")} onCheck={() => {}} />
        : <TldPage tld={tld()!} price={priceRange(prices())} premium={premium().length}
            reserved={reserved().length + 1} auctions={props.auctions}
            onClaims={(on) => setTlds((list) => list.map((item) =>
              item.name === open() ? { ...item, state: on ? "working" as const : "off" as const } : item))}
            onPrice={() => setPage("price")} onPremium={() => setPage("premium")} onReserved={() => setPage("reserved")} onGift={() => setPage("gift")}
            onRecords={() => setPage("records")} />}
    </ManagementShell>
  );
}

/** Press through it: every line opens, and Save keeps the change until reload. */
export const TryIt: Story = { name: "Try it", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage /> };
export const OneTld: Story = { name: "A TLD’s own page", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" /> };
export const Price: Story = { name: "A price for every length", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" /> };
/** One price for every year, which is how it starts. */
export const PriceOfOneLength: Story = { name: "The price of one length", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" editing={3} /> };
export const LaterYears: Story = {
  name: "Another price after the first year",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="price" editing={3} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("switch", { name: "Same price every year" }));
    const after = page.getByRole("textbox", { name: "Every year after, USDm" });
    await userEvent.clear(after);
    await userEvent.type(after, "60");
    await userEvent.type(after, "$");
    await expect(after).toHaveValue("60");
    await expect(page.getByRole("button", { name: "Done" })).toBeEnabled();
  },
};
export const FreeNames: Story = { name: "A length that is free", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" editing={0} /> };
export const PriceTooLow: Story = {
  name: "A shorter name that costs less",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="price" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /^3 characters/u }));
    const field = await page.findByRole("textbox", { name: "First year, USDm" });
    await userEvent.clear(field);
    await userEvent.type(field, "20");
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByText("At least $25. Shorter names can’t cost less.")).toBeVisible();
    await waitFor(() => expect(within(canvasElement).getByRole("button", { name: "Save" })).toBeDisabled());
  },
};
export const PremiumNames: Story = { name: "Premium names", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="premium" /> };
export const AddPremiumName: Story = {
  name: "Add a premium name",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="premium" adding={{ label: "echo", price: { first: "90" } }} />,
};
export const Reserved: Story = {
  name: "Reserved names",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="reserved" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.type(page.getByRole("textbox", { name: "Username" }), "help");
    await userEvent.click(page.getByRole("button", { name: "Add reserved name" }));
    await expect(page.getByText("help.harbor")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Remove help.harbor" }));
    await expect(page.queryByText("help.harbor")).toBeNull();
    await expect(page.queryByRole("button", { name: "Remove club.harbor" })).toBeNull();
  },
};
export const NotWorking: Story = {
  name: "A TLD that stopped working",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage tlds={[TLDS[0]!, { name: "lights", state: "not-working", claimed: 41 }, { name: "tide", state: "off", claimed: 12 }]} />,
};
export const WrongRecord: Story = {
  name: "A wrong record",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="records" tld="lights" tlds={[TLDS[0]!, { name: "lights", state: "not-working", claimed: 41 }]} />,
};
export const NoTldYet: Story = { name: "No TLD yet", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage tlds={[]} /> };
export const Desktop: Story = { name: "On a computer", render: () => <Manage /> };
export const DesktopTld: Story = { name: "A TLD on a computer", render: () => <Manage page="tld" /> };
/** A community without a coin has no discount line. */
export const PriceWithoutCoin: Story = { name: "Prices without a community coin", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" coin={false} /> };
export const GiftName: Story = {
  name: "Gifting a name",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="gift" gift={{ label: "dj", to: "tidal.harbor" }} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const to = page.getByRole("textbox", { name: "To, username or wallet address" });
    const gift = page.getByRole("button", { name: "Gift" });
    await userEvent.clear(to);
    await userEvent.type(to, "nobody.harbor");
    await expect(page.getByText("Nobody has that username.")).toBeVisible();
    await expect(gift).toBeDisabled();
    await userEvent.clear(to);
    await userEvent.type(to, "0x9f2c7be1048d5a63f0c2914e6b7d85a03e6b3a1c");
    await expect(page.getByText("wavemaker.harbor")).toBeVisible();
    await expect(gift).toBeEnabled();
    await userEvent.clear(to);
    await userEvent.type(to, "tidal.harbor");
    await expect(page.getByText("0x41d70e5cb29f3681a7d4c05e92fb163870c9b08e")).toBeVisible();
    to.blur();
  },
};
export const WithAuctions: Story = { name: "Later: a TLD with auctions", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" auctions={1} /> };
