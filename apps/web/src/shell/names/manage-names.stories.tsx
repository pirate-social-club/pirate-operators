import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import {
  NoTld, PricePage, RecordsPage, RenewalByLengthPage, ReservedNamesPage, SingleNamesPage, TldList, TldPage, type TldRecord,
} from "./manage-names.tsx";
import { priceRange, type LengthPrices, type PricedName, type UsernameTld } from "./names-model.ts";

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
const PRICES: LengthPrices = ["Free", "5", "5", "25", "25", "50", "100", "500"];
const COIN_PRICES: LengthPrices = ["Free", "80,000", "80,000", "400,000", "400,000", "", "", ""];
const SINGLE: readonly PricedName[] = [{ label: "dj", price: "250" }, { label: "radio", price: "90" }];
const records = (wrong: boolean): readonly TldRecord[] => [
  { type: "TXT", value: "verify=8c4a…6ef2", state: "ok" },
  { type: "GLUE4", value: wrong ? "ns1.lights. 198.51.100.4" : "ns1.lights. 203.0.113.7", state: wrong ? "wrong" : "ok" },
  { type: "DS", value: "41712 13 2 5d21…dcc8", state: "ok" },
];

type Page = "both" | "list" | "tld" | "price" | "single" | "reserved" | "records";
const TITLES: Partial<Record<Page, string>> = {
  price: "Price", both: "Price", single: "Single names", reserved: "Reserved names", records: "Handshake records",
};

/** Works like the finished pages, and forgets everything on reload. */
function Manage(props: {
  page?: Page; tld?: string; tlds?: readonly UsernameTld[]; prices?: LengthPrices;
  adding?: PricedName; coin?: boolean; auctions?: number;
}) {
  const start = untrack(() => ({ page: props.page ?? "list", tld: props.tld ?? "harbor",
    tlds: props.tlds ?? TLDS, prices: props.prices ?? PRICES }));
  const [page, setPage] = createSignal<Page>(start.page);
  const [open, setOpen] = createSignal(start.tld);
  const [tlds, setTlds] = createSignal(start.tlds);
  const [prices, setPrices] = createSignal(start.prices);
  const [yearly, setYearly] = createSignal("0.10");
  const [single, setSingle] = createSignal(SINGLE);
  const [reserved, setReserved] = createSignal<readonly string[]>(["support", "admin"]);
  const tld = () => tlds().find((item) => item.name === open());
  const back = () => setPage((now) => (now === "tld" || now === "list" ? "list" : "tld"));
  return (
    <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" groups={GROUPS} active={USERNAMES}
      title={page() === "list" ? undefined : TITLES[page()] ?? "." + open()}
      onSection={() => setPage("list")} onBack={back} onExit={() => {}}>
      {tlds().length === 0 ? <NoTld onAdd={() => {}} />
        : page() === "list" ? <TldList tlds={tlds()} onAdd={() => {}} onOpen={(name) => { setOpen(name); setPage("tld"); }} />
        : page() === "price" ? <PricePage prices={prices()} yearly={yearly()}
            coin={props.coin ? { symbol: "HARBOR", prices: COIN_PRICES, onePerMember: true, open: true } : undefined}
            onSave={(next) => { setPrices(next.prices); setYearly(next.yearly); setPage("tld"); }} />
        : page() === "both" ? <RenewalByLengthPage first={PRICES} after={["Free", "10", "10", "50", "50", "100", "200", "1,000"]} />
        : page() === "single" ? <SingleNamesPage tld={open()} names={single()} adding={props.adding}
            onSave={(names) => { setSingle(names); setPage("tld"); }} />
        : page() === "reserved" ? <ReservedNamesPage tld={open()} own="club" names={reserved()} onChange={setReserved} />
        : page() === "records" ? <RecordsPage records={records(tld()?.state === "not-working")} onCheck={() => {}} />
        : <TldPage tld={tld()!} price={priceRange(prices())} single={single().length}
            reserved={reserved().length + 1} auctions={props.auctions}
            onClaims={(on) => setTlds((list) => list.map((item) =>
              item.name === open() ? { ...item, state: on ? "working" as const : "off" as const } : item))}
            onPrice={() => setPage("price")} onSingle={() => setPage("single")} onReserved={() => setPage("reserved")}
            onRecords={() => setPage("records")} />}
    </ManagementShell>
  );
}

/** Press through it: every line opens, and Save keeps the change until reload. */
export const TryIt: Story = { name: "Try it", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage /> };
export const OneTld: Story = { name: "A TLD’s own page", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" /> };
export const Price: Story = { name: "A price for every length", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" /> };
export const PriceTooLow: Story = {
  name: "A shorter name that costs less",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="price" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const field = page.getByRole("textbox", { name: "3 characters, USDm" });
    await userEvent.clear(field);
    await userEvent.type(field, "20");
    await expect(page.getByText("At least $25. Shorter names can’t cost less.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  },
};
export const SingleNames: Story = { name: "Single names", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="single" /> };
export const AddSingleName: Story = {
  name: "Add a single name",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="single" adding={{ label: "echo", price: "90" }} />,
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
export const PriceInCoin: Story = { name: "Later: prices in the community’s coin", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" coin /> };
export const WithAuctions: Story = { name: "Later: a TLD with auctions", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" auctions={1} /> };
/** Needs a change in the contract first: today one renewal price counts for all names on a TLD. */
export const RenewalByLength: Story = {
  name: "To discuss: a renewal price for every length",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="both" />,
};
