import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { Show, createSignal, untrack } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { NotificationsContent } from "../notifications-content.tsx";
import { ChooseHandleOnTld, HandlesList, RenewName, type NameAnswer, type RenewChoice } from "./claim-names.tsx";
import { REMIND_DAYS, type OwnedName } from "./names-model.ts";
import { NamesPage } from "./names-parts.tsx";
import { nameDay, nameText } from "./names-locale.ts";
import { inArabic } from "../../../test/story-language.ts";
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
/** Every year after the first, as on the Price page. Names of 8 or more characters stay free there. */
const LATER = ["1,000", "200", "100", "25", "25", "5", "5"];
const lengthOf = (label: string) => [...new Intl.Segmenter("en").segment(label)].length;
const TAKEN: Record<string, readonly string[]> = { nightowls: ["harbor"], tidewater: ["harbor", "lights"] };
const RESERVED = ["harbormaster", "support", "admin"];

/** Stands in for the claim service. One emoji counts as one character. */
function answerFor(label: string, tld: string, used: readonly string[] = []): NameAnswer {
  if (!label) return { kind: "empty" };
  if (/[\s!-,./:-@[-`{-~]/.test(label)) return { kind: "invalid" };
  if (label.includes("\u200d")) return { kind: "emoji" };
  if (RESERVED.includes(label)) return { kind: "reserved" };
  if (TAKEN[label]?.includes(tld)) return { kind: "taken" };
  const length = lengthOf(label);
  return length >= 8 ? { kind: used.includes(tld) ? "used" : "available" } : { kind: "priced", price: PRICES[length - 1]! };
}

function Claim(props: { label: string; tld?: string; tlds?: readonly string[]; desktop?: boolean; used?: readonly string[]; later?: string }) {
  const start = untrack(() => ({ label: props.label, tlds: props.tlds ?? ["harbor", "lights"], tld: props.tld ?? "harbor", desktop: props.desktop, used: props.used ?? [] }));
  const [label, setLabel] = createSignal(start.label);
  const [tld, setTld] = createSignal(start.tld);
  const [open, setOpen] = createSignal(true);
  const can = (name: string, on: string) => ["available", "priced"].includes(answerFor(name, on, start.used).kind);
  // Moves to a TLD where the name can be had, so a taken one is never in the way.
  // Without one, the line is about a TLD where another name would still work.
  const write = (next: string) => {
    const name = next.toLowerCase();
    setLabel(name);
    setTld((now) => (can(name, now) ? now : start.tlds.find((one) => can(name, one)) ?? start.tlds.find((one) => !start.used.includes(one)) ?? now));
  };
  return (
    <>
      <CommunityPageShell community={{ id: "harbor-collective", name: "Harbor Collective", posts: [] }} />
      <ChooseHandleOnTld open={open()} forceMobile={!start.desktop} label={label()} tld={tld()} tlds={start.tlds}
        answer={(on) => answerFor(label(), on, start.used)} renewal={() => LATER[lengthOf(label()) - 1] ?? props.later ?? "0"} onLabel={write} onTld={setTld}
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
    await expect(page.getByText("Free.")).toBeVisible();
  },
};
/** Only where the owner set a price for the years after the first. */
export const LaterYearsCost: Story = { name: "Free only in the first year", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="nightowl" later="1" /> };
/** One free name per member on each TLD. */
export const FreeOneUsed: Story = { name: "The free one on a TLD is used", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="wavemaker" tld="lights" used={["harbor"]} /> };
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
export const Invalid: Story = { name: "A character no name can have", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="ab!" /> };
export const EmojiRefused: Story = { name: "An emoji joined from several", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Claim label="👨‍👩‍👧" /> };
export const Desktop: Story = { name: "On a computer", render: () => <Claim label="nightowl" desktop /> };

const OWNED: readonly OwnedName[] = [
  { name: "nightowl.harbor", expires: "28 Dec 2027", days: 364, renewBy: "27 Jan" },
  { name: "nightowl.lights", expires: "3 Mar 2027", days: 64, renewBy: "2 Apr" },
  { name: "dj.harbor", expires: "28 Dec 2027", days: 364, renewBy: "27 Jan" },
];
const PER_YEAR: Record<string, number> = { "nightowl.harbor": 0, "nightowl.lights": 5, "dj.harbor": 200 };
const DAY = 86_400_000;
const later = (date: string, days: number) => nameDay(Date.parse(`${ENDS.get(date) ?? date} UTC`) + days * DAY);
/** The Arabic day of a made-up name, back to the one it was made from. */
const ENDS = new Map<string, string>();
const ARABIC_OWNED = (): readonly OwnedName[] => [OWNED[0]!, { ...OWNED[1]!, expires: "10 Jan 2027", days: 12 }, { ...OWNED[2]!, expires: "20 Dec 2026", days: -9, renewBy: "19 Jan 2027" }]
  .map((owned) => {
    const expires = nameDay(Date.parse(`${owned.expires} UTC`));
    ENDS.set(expires, owned.expires);
    return { ...owned, expires, renewBy: owned.days < 0 ? nameDay(Date.parse(`${owned.renewBy} UTC`), false) : owned.renewBy };
  });
/** As in the contract: a year is 365 days and starts where the last one ends, also for an expired name. */
const renewalsOf = (owned: OwnedName, has: number): readonly RenewChoice[] => [1, 2, 5].map((years) => {
  const price = PER_YEAR[owned.name]! * years;
  return { years, price: price.toLocaleString("en-US"), expires: later(owned.expires, years * 365), enough: price <= has };
});


function Handles(props: { names?: readonly OwnedName[]; renewing?: string; empty?: boolean; desktop?: boolean; phase?: "waiting" | "done" | "failed" }) {
  const start = untrack(() => ({ names: props.names ?? OWNED, renewing: props.renewing, has: props.empty ? 0 : 500, phase: props.phase, desktop: props.desktop }));
  const [names, setNames] = createSignal(start.names);
  const [shown, setShown] = createSignal("nightowl.harbor");
  const [renewing, setRenewing] = createSignal(start.renewing);
  const [phase, setPhase] = createSignal(start.phase);
  const choices = (name: string) => renewalsOf(names().find((one) => one.name === name)!, start.has);
  return (
    <NamesPage title={nameText("handles")} onBack={() => {}}>
      <HandlesList names={names()} shown={shown()} onShow={setShown} onRenew={setRenewing} onAdd={() => {}} market="https://opensea.io" />
      <Show when={renewing()} keyed>
        {(name) => (
          <RenewName open forceMobile={!start.desktop} name={name} choices={choices(name)} phase={phase()}
            onRetry={() => setPhase(undefined)} onClose={() => { setRenewing(undefined); setPhase(undefined); }}
            onRenew={(years) => {
              const to = choices(name).find((choice) => choice.years === years)!.expires;
              setNames((all) => all.map((one) => one.name === name
                ? { ...one, expires: to, days: one.days + years * 365, renewBy: later(to, 30).replace(/ \d{4}$/u, "") } : one));
              setRenewing(undefined);
            }} />
        )}
      </Show>
    </NamesPage>
  );
}
export const YourHandles: Story = {
  name: "A member’s handles",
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
/** Close to the day, and after it. An expired name is off the posts until it is renewed. */
export const HandlesExpiring: Story = {
  name: "Handles that run out",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Handles names={[
    OWNED[0]!,
    { name: "nightowl.lights", expires: "10 Jan 2027", days: 12, renewBy: "9 Feb" },
    { name: "dj.harbor", expires: "20 Dec 2026", days: -9, renewBy: "19 Jan" },
  ]} />,
};
export const Renew: Story = {
  name: "Renewing",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Handles renewing="nightowl.lights" />,
  play: async ({ canvasElement }) => {
    const page = body(canvasElement);
    await userEvent.click(await page.findByRole("radio", { name: /2 years/u }));
    await expect(page.getByText("2 Mar 2029")).toBeVisible();
    await expect(page.getByText("$10")).toBeVisible();
  },
};
export const RenewFree: Story = { name: "Renewing a free name", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Handles renewing="nightowl.harbor" /> };
export const RenewNotEnough: Story = { name: "Renewing without enough USDm", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Handles renewing="dj.harbor" empty /> };
export const DesktopRenew: Story = { name: "Renewing on a computer", render: () => <Handles renewing="dj.harbor" desktop /> };
export const RenewWaiting: Story = { name: "Renewing: waiting", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Handles renewing="nightowl.lights" phase="waiting" /> };
export const RenewDone: Story = { name: "Renewing: done", globals: { viewport: { value: "phone", isRotated: false } }, render: () => <Handles renewing="nightowl.lights" phase="done" /> };
export const RenewFailed: Story = {
  name: "Renewing: failed",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => <Handles renewing="nightowl.lights" phase="failed" />,
};
/** The same screens in Arabic. */
const arabic = { globals: { viewport: { value: "phone", isRotated: false } }, beforeEach: inArabic } as const;
export const ArabicClaim: Story = { ...arabic, name: "Arabic: every TLD on its own line", render: () => <Claim label="nightowls" tld="lights" tlds={["harbor", "lights", "tide"]} later="1" /> };
export const ArabicTaken: Story = { ...arabic, name: "Arabic: taken", render: () => <Claim label="tidewater" /> };
export const ArabicUsed: Story = { ...arabic, name: "Arabic: the free one is used", render: () => <Claim label="wavemaker" tlds={["harbor"]} used={["harbor"]} /> };
export const ArabicHandles: Story = { ...arabic, name: "Arabic: a member’s handles", render: () => <Handles names={ARABIC_OWNED()} /> };
export const ArabicRenew: Story = { ...arabic, name: "Arabic: renewing", render: () => <Handles names={ARABIC_OWNED()} renewing="nightowl.lights" /> };
export const ArabicDone: Story = { ...arabic, name: "Arabic: renewed", render: () => <Handles names={ARABIC_OWNED()} renewing="nightowl.lights" phase="done" /> };
/** Twice before the day and once when it has passed. Each opens Handles with the sheet for that name. */
export const Reminders: Story = {
  name: "Reminders in Notifications",
  globals: { viewport: { value: "phone", isRotated: false } },
  render: () => (
    <NamesPage title="Notifications" onBack={() => {}}>
      <NotificationsContent view={{ status: "ready", todos: [], results: [
        { id: "expired", tone: "problem", text: "dj.harbor has expired. Renew by 19 Jan", age: "1h", unread: true, href: "#handles" },
        { id: "week", tone: "not-passed", text: `nightowl.lights expires in ${REMIND_DAYS[1]} days`, age: "2d", href: "#handles" },
        { id: "month", tone: "not-passed", text: `nightowl.lights expires in ${REMIND_DAYS[0]} days`, age: "23d", href: "#handles" },
      ] }} />
    </NamesPage>
  ),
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
