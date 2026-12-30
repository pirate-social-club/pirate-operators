import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import {
  GiftNamePage, NoTld, PremiumNamesPage, PricePage, RecordsPage, ReservedNamesPage, SaveSheet, TldList, TldPage, type SavePhase, type TldRecord,
} from "./manage-names.tsx";
import type { FindRecipient } from "./names-parts.tsx";
import { findPerson } from "./names-story-people.ts";
import { priceRange, tokenAmount, type LengthPrices, type PremiumName, type UsernameTld } from "./names-model.ts";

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
  { name: "harbor", state: "working", claims: true, claimed: 128 },
  { name: "lights", state: "confirming", claims: true, claimed: 0 },
];
const PRICES: LengthPrices = [
  { first: "0" }, { first: "5" }, { first: "5" }, { first: "25" }, { first: "25" },
  { first: "50", after: "100" }, { first: "100", after: "200" }, { first: "500", after: "1000" },
];
const PREMIUM: readonly PremiumName[] = [
  { label: "dj", price: { first: "250" } }, { label: "radio", price: { first: "90", after: "180" } },
];
const BINDING = "names-v5=chain:4326;registry:0x5b1e7c9a4d3f20816e7b5a9c0d2f4e6831a7c5b9;controller:0x41d70e5cb29f3681a7d4c05e92fb163870c9b08e;holder:hs1qqypqxpq9qcrsszg2pvxq6rs0zqg3yyc50gg5vw;nonce:8c4a1f5be20d4c7796d0a1b2c3d46ef2";
const GLUE = "ns1.lights. 203.0.113.7";
const DS = "41712 13 2 5d2190ab34cd56ef78a90b1c2d3e4f5061728394a5b6c7d8e9f00112233fdcc8";
/** The value is what the record has to be. What was found is only there when it differs. */
const records = (state: UsernameTld["state"] | undefined): readonly TldRecord[] => {
  if (state === "unknown") return [
    { type: "TXT", value: BINDING, state: "unknown" }, { type: "GLUE4", value: GLUE, state: "unknown" }, { type: "DS", value: DS, state: "unknown" },
  ];
  return [
    { type: "TXT", value: BINDING, state: "ok" },
    state === "not-working" ? { type: "GLUE4", value: GLUE, found: "ns1.lights. 198.51.100.4", state: "wrong" } : { type: "GLUE4", value: GLUE, state: "ok" },
    { type: "DS", value: DS, state: "ok" },
  ];
};

type Page = "list" | "tld" | "price" | "premium" | "reserved" | "gift" | "records";
const TITLES: Partial<Record<Page, string>> = {
  price: "Price", premium: "Premium names", reserved: "Reserved names", gift: "Gift a name", records: "Handshake records",
};

/** Works like the finished pages, and forgets everything on reload. */
function Manage(props: {
  page?: Page; tld?: string; tlds?: readonly UsernameTld[]; prices?: LengthPrices;
  adding?: PremiumName; editing?: number; coin?: false; gift?: { label: string; to: string }; auctions?: number; records?: readonly TldRecord[]; find?: FindRecipient;
  /** Before anything can be saved: the same pages, only to look at. */
  look?: boolean; names?: readonly PremiumName[];
  /** The community's own address on this TLD isn't reserved. */
  addressOpen?: boolean; saving?: "saving" | "next"; save?: SavePhase; reserved?: readonly string[];
}) {
  const start = untrack(() => ({ page: props.page ?? "list", tld: props.tld ?? "harbor",
    tlds: props.tlds ?? TLDS, prices: props.prices ?? PRICES }));
  const [page, setPage] = createSignal<Page>(start.page);
  const [open, setOpen] = createSignal(start.tld);
  const [tlds, setTlds] = createSignal(start.tlds);
  const [prices, setPrices] = createSignal(start.prices);
  const [percents, setPercents] = createSignal({ discount: "10", royalty: "5" });
  const [premium, setPremium] = createSignal(untrack(() => props.names ?? PREMIUM));
  const [reserved, setReserved] = createSignal<readonly string[]>(untrack(() => props.reserved ?? ["support", "admin"]));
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
            onSave={props.look ? undefined : (next, fees) => { setPrices(next); setPercents(fees); setPage("tld"); }} />
        : page() === "gift" ? <GiftNamePage find={props.find ?? findPerson} tld={open()} label={props.gift?.label} to={props.gift?.to} onGift={() => setPage("tld")}
            after={(label) => {
              const length = [...label].length;
              const special = premium().find((one) => one.label === label);
              const price = special?.price ?? prices()[Math.max(0, 8 - length)];
              if (!label || !price || price.off || price.varies) return undefined;
              const first = tokenAmount(price.first);
              if (first === null || (first === 0n && (special || length < 8))) return undefined;
              if (price.after === undefined) return price.first;
              return tokenAmount(price.after) === null ? undefined : price.after;
            }} />
        : page() === "premium" ? <PremiumNamesPage tld={open()} names={premium()} adding={props.adding}
            onSave={props.look ? undefined : (names) => { setPremium(names); setPage("tld"); }} />
        : page() === "reserved" ? <ReservedNamesPage tld={open()} own="club" names={reserved()} ownOpen={props.addressOpen} onReserveOwn={() => {}}
            onSave={props.look ? undefined : (names) => { setReserved(names); setPage("tld"); }}
            held={props.look ? [{ label: "vault", by: "For an auction" }, { label: "nightowl", by: "0x7099…79C8" }] : undefined} />
        : page() === "records" ? <RecordsPage records={props.records ?? records(tld()?.state)} onCheck={() => {}} />
        : <TldPage tld={tld()!} openAddress={props.addressOpen ? "club" : undefined} saving={props.saving} onSaving={() => {}} price={priceRange(prices())} premium={premium().length}
            reserved={reserved().length + (props.addressOpen ? 0 : 1)} auctions={props.auctions}
            onClaims={(on) => setTlds((list) => list.map((item) =>
              item.name === open() ? { ...item, claims: on, sales: on } : item))}
            onSales={props.look ? undefined : (on) => setTlds((list) => list.map((item) => item.name === open() ? { ...item, sales: on } : item))}
            onPrice={() => setPage("price")} onPremium={() => setPage("premium")} onReserved={() => setPage("reserved")} onGift={props.look ? undefined : () => setPage("gift")}
            onRecords={() => setPage("records")} />}
      <SaveSheet open={props.save !== undefined} phase={props.save ?? "preparing"} steps={3} saved={1} wallet={props.save === "wrong-wallet" ? "0x7099…79C8" : undefined}
        onNext={() => {}} onCheck={() => {}} onAgain={() => {}} onRetry={() => {}} onClose={() => {}} />
    </ManagementShell>
  );
}

/** Press through it: every line opens, and Save keeps the change until reload. */
export const TryIt: Story = { name: "Try it", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage /> };
export const OneTld: Story = { name: "A TLD’s own page", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" /> };
export const PaidNamesOff: Story = {
  name: "Only the free names are on",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="tld" tlds={[{ name: "harbor", state: "working", claims: true, sales: false, claimed: 128 }]} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole("button", { name: "Turn on" })).toBeVisible();
  },
};
export const PaidNamesOn: Story = { name: "Only the paid names are on", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" tlds={[{ name: "harbor", state: "working", claims: false, sales: true, claimed: 128 }]} /> };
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
    const done = page.getByRole("button", { name: "Done" });
    await expect(after).toHaveValue("60$");
    await expect(done).toBeDisabled();
    await userEvent.keyboard("{Backspace}");
    await expect(after).toHaveValue("60");
    await expect(done).toBeEnabled();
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
/** Before prices can be saved here: no fields, nothing to press. */
const nothingToPress: Story["play"] = async ({ canvasElement }) => {
  const main = within(within(canvasElement).getByRole("main"));
  for (const name of ["Save", "Add name", "Add reserved name"]) await expect(main.queryByRole("button", { name })).toBeNull();
  await expect(main.queryByRole("textbox")).toBeNull();
  await expect(main.queryByRole("button", { name: /characters|\.harbor/u })).toBeNull();
};
export const LookTld: Story = {
  name: "Only to look at, a TLD",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage look page="tld" tlds={[{ name: "harbor", state: "working", claims: true, sales: false, claimed: 128 }]} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("Paid names are off")).toBeVisible();
    await expect(page.queryByRole("button", { name: "Turn on" })).toBeNull();
    await expect(page.queryByText("Gift a name")).toBeNull();
  },
};
export const LookPrice: Story = {
  name: "Only to look at, prices",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage look coin={false} page="price" prices={[{ first: "0", after: "0.1" }, { first: "5" }, { first: "7.5" }, { first: "25" }, { first: "25" }, { first: "50", after: "100" }, { first: "100", after: "200" }, { first: "0", off: true }]} />,
  play: async (context) => {
    await nothingToPress!(context);
    const main = within(within(context.canvasElement).getByRole("main"));
    await expect(main.getByText("then $0.10")).toBeVisible();
    await expect(main.getByText("$7.50")).toBeVisible();
  },
};
export const LookPremium: Story = { name: "Only to look at, premium names", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage look page="premium" />, play: nothingToPress };
export const LookNoPremium: Story = { name: "Only to look at, no premium names", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage look page="premium" names={[]} />, play: nothingToPress };
export const LookReserved: Story = { name: "Only to look at, reserved names", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage look page="reserved" />, play: nothingToPress };
/** Only that one row, because an empty list would look broken. */
export const LookNoReserved: Story = {
  name: "Only to look at, no reserved names",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" groups={GROUPS} active={USERNAMES} title="Reserved names"
    onSection={() => {}} onBack={() => {}} onExit={() => {}}>
    <ReservedNamesPage tld="harbor" names={[]} />
  </ManagementShell>,
  play: async ({ canvasElement }) => { await expect(within(canvasElement).getByText("No reserved names")).toBeVisible(); await expect(within(canvasElement).queryByText("Your address")).toBeNull(); },
};
/** Its prices and names are still being read. */
export const PricesBeingRead: Story = {
  name: "A TLD whose prices are being checked",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" groups={GROUPS} active={USERNAMES} title=".harbor"
    onSection={() => {}} onBack={() => {}} onExit={() => {}}>
    <TldPage tld={{ name: "harbor", state: "working", claims: true, claimed: 128 }} checking={{ price: true, names: true }} onClaims={() => {}} onRecords={() => {}} />
  </ManagementShell>,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getAllByText("Checking…")).toHaveLength(3);
    await expect(within(canvasElement).queryByText("Couldn’t check")).toBeNull();
  },
};
/** Its prices and names could not be read. The switch still works. */
export const PricesNotRead: Story = {
  name: "A TLD whose prices couldn’t be checked",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" groups={GROUPS} active={USERNAMES} title=".harbor"
    onSection={() => {}} onBack={() => {}} onExit={() => {}}>
    <TldPage tld={{ name: "harbor", state: "working", claims: true, claimed: 128 }} onClaims={() => {}} onRecords={() => {}} />
  </ManagementShell>,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getAllByText("Couldn’t check")).toHaveLength(3);
    await expect(page.getByRole("switch", { name: "Members can claim" })).toBeEnabled();
  },
};
export const NotWorking: Story = {
  name: "A TLD that stopped working",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage tlds={[TLDS[0]!, { name: "lights", state: "not-working", claims: true, claimed: 41 }, { name: "tide", state: "working", claims: false, claimed: 12 }]} />,
};
export const WrongRecord: Story = {
  name: "A wrong record",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="records" tld="lights" tlds={[TLDS[0]!, { name: "lights", state: "not-working", claims: true, claimed: 41 }]} />,
};
export const MissingRecords: Story = {
  name: "Records that are missing",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="records" tld="lights" records={[
    { type: "TXT", value: BINDING, state: "missing" }, { type: "GLUE4", value: GLUE, state: "ok" }, { type: "DS", value: DS, state: "missing" },
  ]} />,
};
/** Turned off by the owner, and its records are wrong as well. Names on it need them. */
export const OffAndNotWorking: Story = {
  name: "A TLD that is off and not working",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage tlds={[TLDS[0]!, { name: "lights", state: "not-working", claims: false, claimed: 41 }]} />,
};
/** Handshake or the list of names did not answer. That is not 0 names, and nothing is wrong. */
export const CouldNotCheck: Story = {
  name: "A TLD that couldn’t be checked",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage tlds={[TLDS[0]!, { name: "lights", state: "unknown", claims: true }]} />,
};
/** Nothing to copy: the DS is not there before the zone is signed, and the other NS has to go. */
export const NothingToCopy: Story = {
  name: "Records without a value to copy",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="records" tld="lights" records={[
    { type: "TXT", value: BINDING, state: "ok" }, { type: "GLUE4", value: GLUE, state: "ok" },
    { type: "NS", found: "ns1.example.", state: "wrong" }, { type: "DS", state: "unknown" },
  ]} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByRole("button", { name: "Copy TXT" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Copy NS" })).toBeNull();
    await expect(page.queryByRole("button", { name: "Copy DS" })).toBeNull();
  },
};
/** The server can't say what the DS has to be, so nobody is told to remove it. */
export const DsNotChecked: Story = {
  name: "A DS that couldn’t be checked",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="records" tld="lights" records={[
    { type: "TXT", value: BINDING, state: "ok" }, { type: "GLUE4", value: GLUE, state: "ok" }, { type: "DS", found: DS, state: "unknown" },
  ]} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(page.getByText("Couldn’t check the records.")).toBeVisible();
    await expect(page.queryByText("Remove this one")).toBeNull();
  },
};
export const CouldNotCheckTld: Story = {
  name: "Its own page, not checked",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="tld" tld="lights" tlds={[TLDS[0]!, { name: "lights", state: "unknown", claims: true }]} />,
};
export const CouldNotCheckRecords: Story = {
  name: "Its records, not checked",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="records" tld="lights" tlds={[TLDS[0]!, { name: "lights", state: "unknown", claims: true }]} />,
};
export const NoTldYet: Story = { name: "No TLD yet", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage tlds={[]} /> };
export const Desktop: Story = { name: "On a computer", render: () => <Manage /> };
export const DesktopTld: Story = { name: "A TLD on a computer", render: () => <Manage page="tld" /> };
/** A community without a coin has no discount line. */
export const PriceWithoutCoin: Story = { name: "Prices without a community coin", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" coin={false} /> };
export const GiftChecking: Story = { name: "Gifting: looking the username up", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="gift" find={() => "checking"} gift={{ label: "dj", to: "tidal.harbor" }} /> };
export const GiftNotChecked: Story = { name: "Gifting: the username couldn’t be looked up", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="gift" find={() => "unavailable"} gift={{ label: "dj", to: "tidal.harbor" }} /> };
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

/** Saving with the wallet. The sheet only follows what the server and the wallet say. */
export const SaveWallet: Story = { name: "Saving: the wallet asks", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="wallet" /> };
export const SaveWaiting: Story = { name: "Saving: on its way", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="saving" /> };
export const SaveNext: Story = { name: "Saving: the next part", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="next" /> };
export const SaveDone: Story = { name: "Saving: done", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" save="done" /> };
export const SaveRejected: Story = { name: "Saving: not confirmed", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="rejected" /> };
export const SaveFailed: Story = { name: "Saving: it failed", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="failed" /> };
export const SavePart: Story = { name: "Saving: only a part was saved", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="part" /> };
export const SaveChanged: Story = { name: "Saving: something changed meanwhile", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="changed" /> };
export const SaveWrongWallet: Story = { name: "Saving: another wallet", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="wrong-wallet" /> };
export const SaveOwner: Story = { name: "Saving: only the owner can", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="owner" /> };
export const StillSaving: Story = { name: "A TLD while a change is on its way", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" saving="saving" /> };
export const NextPartWaits: Story = { name: "A TLD with a part left to confirm", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" saving="next" /> };
export const AddressOpen: Story = { name: "The community’s address isn’t reserved", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="tld" addressOpen /> };
export const ReserveAddress: Story = { name: "Reserving the community’s address", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="reserved" addressOpen /> };
/** One save takes sixteen names, so the seventeenth waits. */
export const SixteenAtOnce: Story = {
  name: "Sixteen reserved names in one save",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="reserved" reserved={[]} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const field = await page.findByRole("textbox", { name: "Username" });
    for (let i = 1; i <= 16; i++) await userEvent.type(field, `name${i}{Enter}`);
    await waitFor(() => expect(page.getByText("Save before adding more.")).toBeVisible());
    await expect(page.getByRole("button", { name: "Add reserved name" })).toBeDisabled();
    await expect(page.getByText("name16.harbor")).toBeInTheDocument();
  },
};
/** A decimal comma works on phones. An ambiguous price needs clarification. */
export const CommaInAPrice: Story = {
  name: "A price typed with a comma",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="price" editing={3} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const field = await page.findByRole("textbox", { name: "First year, USDm" });
    await userEvent.clear(field);
    await userEvent.type(field, "25,5");
    await expect(field).toHaveValue("25,5");
    await userEvent.clear(field);
    await userEvent.click(field);
    await userEvent.paste("1,000");
    await expect(field).toHaveValue("1,000");
    await expect(page.getByText("1000 or 1.000?")).toBeVisible();
    const done = page.getByRole("button", { name: "Done" });
    await expect(done).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.paste("1,000.00");
    await expect(field).toHaveValue("1,000.00");
    await expect(done).toBeEnabled();
    await userEvent.clear(field);
    await userEvent.type(field, "25,5");
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByText("$25.50")).toBeInTheDocument();
  },
};
/** The contract keeps two decimals of a percentage. */
export const RoyaltyDecimals: Story = {
  name: "A royalty with too many decimals",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="price" />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const save = await page.findByRole("button", { name: "Save" });
    await expect(save).toBeDisabled();
    const field = page.getByRole("textbox", { name: "Royalty, percent" });
    await userEvent.clear(field);
    await userEvent.type(field, "1,25");
    await waitFor(() => expect(save).toBeEnabled());
    await userEvent.type(field, "4");
    await waitFor(() => expect(save).toBeDisabled());
  },
};
const MANY: readonly PremiumName[] = Array.from({ length: 18 }, (_, at) => ({ label: `name${at + 1}`, price: { first: "50" } }));
/** Sixteen are removed; the other two can't be opened until those are saved. */
export const SixteenRemoved: Story = {
  name: "Sixteen premium names changed in one save",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="premium" names={MANY} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    for (let at = 1; at <= 16; at++) {
      await userEvent.click(await page.findByRole("button", { name: new RegExp(`^name${at}\\.harbor`) }));
      await userEvent.click(await page.findByRole("button", { name: "Remove" }));
    }
    await waitFor(() => expect(page.getByText("Save before adding more.")).toBeVisible());
    await expect(page.queryByRole("button", { name: /name17/ })).toBeNull();
    await expect(page.getByRole("button", { name: "Save" })).toBeEnabled();
  },
};
export const PremiumKept: Story = {
  name: "A premium name kept for an auction",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Manage page="premium" names={[...PREMIUM, { label: "vault", price: { first: "400" }, by: "For an auction" }]} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole("button", { name: /^dj\.harbor/ })).toBeVisible();
    await expect(page.queryByRole("button", { name: /vault/ })).toBeNull();
  },
};
/** The wallet closed without an answer. Only the moderator can see there whether it sent anything. */
export const SaveUnsure: Story = { name: "Saving: the wallet gave no answer", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Manage page="price" save="unsure" /> };
