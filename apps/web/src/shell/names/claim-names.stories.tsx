import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { ChooseHandleOnTld, HandlesList, type NameAnswer } from "./claim-names.tsx";
import { NamesPage } from "./names-parts.tsx";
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
function answerFor(label: string, tld: string, tlds: readonly string[]): NameAnswer {
  if (!label) return { kind: "empty" };
  if (label.includes("\u200d")) return { kind: "emoji" };
  if (RESERVED.includes(label)) return { kind: "reserved" };
  if (TAKEN[label]?.includes(tld)) return { kind: "taken", free: tlds.find((one) => !TAKEN[label]!.includes(one)) };
  const length = [...new Intl.Segmenter("en").segment(label)].length;
  return length >= 8 ? { kind: "available" } : { kind: "priced", price: PRICES[length - 1]! + " USDm" };
}

function Claim(props: { label: string; tld?: string; tlds?: readonly string[]; desktop?: boolean }) {
  const start = untrack(() => ({ label: props.label, tlds: props.tlds ?? ["harbor", "lights"], tld: props.tld ?? "harbor", desktop: props.desktop }));
  const [label, setLabel] = createSignal(start.label);
  const [tld, setTld] = createSignal(start.tld);
  const [open, setOpen] = createSignal(true);
  return (
    <>
      <CommunityPageShell community={{ id: "harbor-collective", name: "Harbor Collective", posts: [] }} />
      <ChooseHandleOnTld open={open()} forceMobile={!start.desktop} label={label()} tld={tld()} tlds={start.tlds}
        answer={answerFor(label(), tld(), start.tlds)} onLabel={(next) => setLabel(next.toLowerCase())} onTld={setTld}
        onSubmit={() => setOpen(false)} onClose={() => setOpen(false)} />
    </>
  );
}
const body = (canvasElement: HTMLElement) => within(canvasElement.ownerDocument.body);

/** Type a name of any length, with emoji too, and change the ending. */
export const TryIt: Story = { name: "Try it", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="" /> };
export const ChooseTld: Story = {
  name: "Choosing the TLD",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Claim label="nightowl" />,
  play: async ({ canvasElement }) => {
    const page = body(canvasElement);
    await userEvent.click(await page.findByRole("button", { name: "Ending .harbor" }));
    await userEvent.click(await page.findByRole("menuitem", { name: ".lights" }));
    await expect(await page.findByRole("button", { name: "Ending .lights" })).toBeVisible();
  },
};
export const OneTld: Story = { name: "With one TLD, as approved", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="nightowl" tlds={["harbor"]} /> };
export const TakenHere: Story = {
  name: "Taken on one TLD, free on another",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Claim label="nightowls" />,
  play: async ({ canvasElement }) => {
    const page = body(canvasElement);
    await expect(await page.findByText("Taken.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Claim handle" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Use nightowls.lights" })).toBeVisible();
  },
};
export const Reserved: Story = { name: "Reserved", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="harbormaster" /> };
export const Priced: Story = { name: "Later: a short name with a price", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="tidal" /> };
export const Emoji: Story = { name: "Emoji in the name and as a TLD", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="nightowl🌊" tlds={["harbor", "🌊"]} /> };
export const OneEmoji: Story = { name: "Later: one emoji costs the same as one letter", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="🌊" /> };
export const EmojiRefused: Story = { name: "An emoji joined from several", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="👨‍👩‍👧" /> };
export const Desktop: Story = { name: "On a computer", render: () => <Claim label="nightowl" desktop /> };

function Handles() {
  const [shown, setShown] = createSignal("nightowl.harbor");
  return (
    <NamesPage title="Handles" onBack={() => {}}>
      <HandlesList names={["nightowl.harbor", "nightowl.lights"]} shown={shown()} open={["tide"]} onShow={setShown} onClaim={() => {}} />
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
  },
};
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
