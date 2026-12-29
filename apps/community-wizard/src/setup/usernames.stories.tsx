import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import {
  AddUsernameTldPage, ConnectUsernameTldPage, UsernameLengthPage, UsernamePricePage,
  UsernameReservedPage, UsernameTldPage, UsernamesPage, setupPriceRange, type SetupNamePrice, type SetupTld,
} from "./usernames-pages.tsx";
import { PRICES, RECORDS } from "./usernames-story-fixtures.ts";

// Paper Names/Setup. For after v1: setup does not have this step yet.
const meta = { title: "Wizard/Flows/Usernames (planned)", tags: ["flow"] } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
const back = () => {};
type At = "list" | "tld" | "price" | "length" | "reserved" | "add" | "connect";
function Journey() {
  const [at, setAt] = createSignal<At>("list");
  const [open, setOpen] = createSignal("harbor");
  const [tlds, setTlds] = createSignal<readonly SetupTld[]>([{ name: "harbor", state: "working" }]);
  const [claims, setClaims] = createSignal(true);
  const [prices, setPrices] = createSignal<readonly SetupNamePrice[]>(PRICES);
  const [length, setLength] = createSignal(0);
  const [reserved, setReserved] = createSignal<readonly string[]>(["support", "admin"]);
  const [added, setAdded] = createSignal("");
  const clean = () => added().trim().replace(/^\./u, "").toLowerCase();
  return (
    <>
      {at() === "tld" ? <UsernameTldPage name={open()} claims={claims()} reserved={reserved().length + 1}
          price={setupPriceRange(prices())} onBack={() => setAt("list")} onClaims={setClaims}
          onPrice={() => setAt("price")} onReserved={() => setAt("reserved")} onDone={() => setAt("list")} />
        : at() === "price" ? <UsernamePricePage prices={prices()} onBack={() => setAt("tld")} onSave={() => setAt("tld")}
            onOpen={(index) => { setLength(index); setAt("length"); }} />
        : at() === "length" ? <UsernameLengthPage length={length()} price={prices()[length()]!} onBack={() => setAt("price")}
            onDone={(price) => { setPrices((list) => list.map((one, place) => (place === length() ? price : one))); setAt("price"); }} />
        : at() === "reserved" ? <UsernameReservedPage tld={open()} own="club" names={reserved()} onChange={setReserved}
            onBack={() => setAt("tld")} onDone={() => setAt("tld")} />
        : at() === "add" ? <AddUsernameTldPage value={added()} onInput={setAdded} onBack={() => setAt("list")} onContinue={() => setAt("connect")} />
        : at() === "connect" ? <ConnectUsernameTldPage name={clean()} records={RECORDS} onBack={() => setAt("add")}
            onCheck={() => { setTlds((list) => [...list, { name: clean(), state: "confirming" }]); setAdded(""); setAt("list"); }} />
        : <UsernamesPage tlds={tlds()} onBack={back} onAdd={() => setAt("add")} onOpen={(name) => { setOpen(name); setAt("tld"); }} />}
    </>
  );
}

/** Press through it. Nothing is saved and nothing is checked. */
export const TryIt: Story = {
  name: "try-it",
  render: () => <Journey />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Add TLD" }));
    await userEvent.type(page.getByRole("textbox", { name: /Handshake TLD/u }), "lights");
    await userEvent.click(page.getByRole("button", { name: "Continue" }));
    await expect(page.getByRole("heading", { name: "Connect your Handshake TLD" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Check" }));
    await expect(page.getByText("Confirming")).toBeVisible();
  },
};
