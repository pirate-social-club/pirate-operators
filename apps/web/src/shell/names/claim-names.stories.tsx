import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { ChooseHandleOnTld, HandlesList, GiftNameSheet, type NameAnswer } from "./claim-names.tsx";
import { NamesPage } from "./names-parts.tsx";
import { findPerson } from "./names-story-people.ts";
import emojiPicture from "./pictures/emoji.svg";
import expiredPicture from "./pictures/expired.svg";
import longPicture from "./pictures/long-name.svg";
import namePicture from "./pictures/name.svg";

const meta = {
  title: "Shell/Flows/Usernames on more than one TLD (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    viewport: { options: { phone: { name: "Phone", styles: { width: "390px", height: "844px" } } } },
    docs: { description: { component:
      "Paper Names/Claim. For after v1. The answers are made up in the story: no claim service, wallet or chain runs here." } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const PRICES = ["500", "100", "50", "25", "25", "5", "5"];
const TAKEN: Record<string, readonly string[]> = { nightowls: ["harbor"], tidewater: ["harbor", "lights"] };
const RESERVED = ["harbormaster", "support", "admin"];

/** Stands in for the claim service. One emoji counts as one character. */
function answerFor(label: string, tld: string): NameAnswer {
  if (!label) return { kind: "empty" };
  if (label.includes("\u200d")) return { kind: "emoji" };
  if (RESERVED.includes(label)) return { kind: "reserved" };
  if (TAKEN[label]?.includes(tld)) return { kind: "taken" };
  const length = [...new Intl.Segmenter("en").segment(label)].length;
  return length >= 8 ? { kind: "available" } : { kind: "priced", price: PRICES[length - 1]! };
}

function Claim(props: { label: string; tld?: string; tlds?: readonly string[]; desktop?: boolean }) {
  const start = untrack(() => ({ label: props.label, tlds: props.tlds ?? ["harbor", "lights"], tld: props.tld ?? "harbor", desktop: props.desktop }));
  const [label, setLabel] = createSignal(start.label);
  const [tld, setTld] = createSignal(start.tld);
  const [open, setOpen] = createSignal(true);
  const can = (name: string, on: string) => ["available", "priced"].includes(answerFor(name, on).kind);
  // Moves to a TLD where the name can be had, so a taken one is never in the way.
  const write = (next: string) => {
    const name = next.toLowerCase();
    setLabel(name);
    setTld((now) => (can(name, now) ? now : start.tlds.find((one) => can(name, one)) ?? now));
  };
  return (
    <>
      <CommunityPageShell community={{ id: "harbor-collective", name: "Harbor Collective", posts: [] }} />
      <ChooseHandleOnTld open={open()} forceMobile={!start.desktop} label={label()} tld={tld()} tlds={start.tlds}
        answer={(on) => answerFor(label(), on)} renewal={() => "0.10"} onLabel={write} onTld={setTld}
        onSubmit={() => setOpen(false)} onClose={() => setOpen(false)} />
    </>
  );
}
const body = (canvasElement: HTMLElement) => within(canvasElement.ownerDocument.body);

/** Type a name of any length, with emoji too, and change the ending. */
export const TryIt: Story = { name: "Try it", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="" /> };
export const ChooseTld: Story = {
  name: "Every TLD on its own line",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Claim label="nightowl" tlds={["harbor", "lights", "tide"]} />,
  play: async ({ canvasElement }) => {
    const page = body(canvasElement);
    await userEvent.click(await page.findByRole("radio", { name: /nightowl\.lights/u }));
    await expect(page.getByRole("radio", { name: /nightowl\.lights/u })).toBeChecked();
    await expect(page.getByText("Free, then $0.10 per year.")).toBeVisible();
  },
};
export const OneTld: Story = { name: "With one TLD, as approved", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="nightowl" tlds={["harbor"]} /> };
export const TakenHere: Story = {
  name: "Taken on one TLD, free on another",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Claim label="nightowls" tld="lights" />,
  play: async ({ canvasElement }) => {
    const page = body(canvasElement);
    await expect(await page.findByRole("radio", { name: /nightowls\.harbor/u })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Claim handle" })).toBeEnabled();
  },
};
export const TakenEverywhere: Story = { name: "Taken everywhere", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="tidewater" /> };
export const Reserved: Story = { name: "Reserved", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="harbormaster" /> };
export const Priced: Story = { name: "Later: a short name with a price", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="tidal" /> };
export const Emoji: Story = { name: "Emoji in the name and as a TLD", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="nightowl🌊" tlds={["harbor", "🌊"]} /> };
export const OneEmoji: Story = { name: "Later: one emoji costs the same as one letter", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="🌊" /> };
export const EmojiRefused: Story = { name: "An emoji joined from several", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="👨‍👩‍👧" /> };
export const Desktop: Story = { name: "On a computer", render: () => <Claim label="nightowl" desktop /> };

function Handles(props: { gifting?: boolean }) {
  const start = untrack(() => props.gifting ?? false);
  const [shown, setShown] = createSignal("nightowl.harbor");
  const [names, setNames] = createSignal<readonly string[]>(["nightowl.harbor", "nightowl.lights", "dj.harbor"]);
  const [gifting, setGifting] = createSignal(start);
  const gift = (name: string) => {
    setNames((list) => list.filter((one) => one !== name));
    setShown((now) => (now === name ? names().find((one) => one !== name) ?? "" : now));
    setGifting(false);
  };
  return (
    <NamesPage title="Handles" onBack={() => {}}>
      <HandlesList names={names()} gifts={{ "dj.harbor": "tidal.harbor" }} shown={shown()} open={["tide"]}
        onShow={setShown} onClaim={() => {}} onGift={() => setGifting(true)} />
      <GiftNameSheet open={gifting()} names={names()} find={findPerson}
        name={start ? "dj.harbor" : undefined} to={start ? "wavemaker.harbor" : undefined} onGift={gift} onClose={() => setGifting(false)} />
    </NamesPage>
  );
}
export const YourHandles: Story = {
  name: "One free handle on every TLD",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Handles />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("radio", { name: /nightowl\.lights/u }));
    await expect(page.getByRole("radio", { name: /nightowl\.lights/u })).toBeChecked();
    await userEvent.click(page.getByRole("radio", { name: /nightowl\.harbor/u }));
    (document.activeElement as HTMLElement | null)?.blur();
  },
};
export const GiftName: Story = { name: "Gifting a name", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Handles gifting /> };
/** These four files are what the contract itself draws. */
export const Pictures: Story = {
  name: "The picture a wallet shows",
  render: () => (
    <main class="flex min-h-dvh flex-wrap content-start gap-5 bg-muted p-5">
      <h1 class="sr-only">The picture a wallet shows</h1>
      <img class="w-[390px] max-w-full" src={namePicture} alt="nightowl.harbor" />
      <img class="w-[390px] max-w-full" src={emojiPicture} alt="🌊.harbor" />
      <img class="w-[390px] max-w-full" src={longPicture} alt="midnight-harbor-radio.harbor" />
      <img class="w-[390px] max-w-full" src={expiredPicture} alt="nightowl.harbor, expired" />
    </main>
  ),
};
