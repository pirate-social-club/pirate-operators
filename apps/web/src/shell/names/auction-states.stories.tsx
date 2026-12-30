import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { createSignal } from "solid-js";
import { expect, userEvent, within } from "storybook/test";
import { inArabic } from "../../../test/story-language.ts";
import { ManagementShell, type ManagementSection } from "../management/management-shell.tsx";
import { AuctionControls, YourAuctions, type AuctionAction, type AuctionState, type MemberAuction, type Recovery } from "./auction-states.tsx";
import { NamesForSale } from "./name-store.tsx";
import { storeText as store } from "./name-store-locale.ts";
import { NamesPage } from "./names-parts.tsx";

const meta = {
  title: "Community/Flows/Auction states (planned)",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    viewport: { options: { phone: { name: "Phone", styles: { width: "390px", height: "844px" } } } },
    docs: { description: { component: "Proposed additions to Paper Names/Store for review. All actions and values are illustrative." } },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const phone = { value: "phone", isRotated: false };
const mobile = { globals: { viewport: phone } };
const arabic = { globals: { viewport: phone, locale: "ar", direction: "rtl" }, beforeEach: inArabic };
const section = "usernames" as ManagementSection;
const deadline = Date.UTC(2027, 0, 7, 18, 30);
const paid = { kind: "paid", price: "$50", renewal: "$25" } as const;
const start = {
  phase: "start", previous: "none", locked: true, held: true, allowed: false,
  sale: { kind: "highest", price: "$20" }, days: 7, renewal: "$25",
} as const;
const release = { phase: "release", previous: "none", locked: true, after: paid } as const;
const held = { phase: "held", result: "unsold", after: paid } as const;
const permission = { phase: "running", bids: "present", blocked: { reason: "permission" } } as const;

function Moderator(props: { state: AuctionState; recovery?: Recovery }) {
  const [state, change] = createSignal<AuctionState>(props.state);
  const [recovery, update] = createSignal<Recovery>(props.recovery ?? { status: "ready", revision: "initial" });
  const wait = () => update({ status: "waiting" });
  function review(next: AuctionState, revision: AuctionAction) {
    change(next);
    update({ status: "ready", revision });
  }
  return <ManagementShell communityId="harbor-collective" communityName="Harbor Collective" active={section} title="echo.harbor"
    groups={[{ label: store("community"), items: [{ id: section, label: store("usernames") }] }]}
    onSection={() => {}} onBack={() => {}} onExit={() => {}}>
    <AuctionControls state={state()} recovery={recovery()} actions={{
      reviewStart: action => review(start, action), reviewRelease: action => review(release, action),
      allow: action => state().phase === "start" ? review({ ...start, allowed: true }, action) : wait(),
      clear: action => review({ ...release, locked: false }, action),
      refundExpired: action => review(release, action),
      create: wait, release: wait, lock: wait, hold: wait, close: wait, settle: wait, cancel: wait,
      enable: wait, renewal: wait, royalty: wait,
    }} />
  </ManagementShell>;
}

export const Held: Story = {
  ...mobile, name: "Not sold, still held", render: () => <Moderator state={held} />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Release name" }));
    await userEvent.click(await page.findByRole("button", { name: "Clear price" }));
    const release = await page.findByRole("button", { name: "Release name" });
    await userEvent.click(release);
    await expect(await page.findByText("Waiting for confirmation…")).toBeVisible();
    await expect(release).toBeDisabled();
  },
};
export const PartialStart: Story = { ...mobile, render: () => <Moderator state={start} /> };
export const StartFalling: Story = { ...mobile, render: () => <Moderator state={{ ...start, locked: false, held: false,
  replaces: "$250", sale: { kind: "drops", price: "$400", floor: "$20" } }} /> };
export const NotStarted: Story = { ...mobile, render: () => <Moderator state={{ ...held, result: "notStarted" }} /> };
export const ReleaseAfterExpiry: Story = { ...mobile, render: () => <Moderator state={{ ...release, previous: "expired" }} /> };
export const Waiting: Story = { ...mobile, render: () => <Moderator state={start} recovery={{ status: "waiting" }} /> };
export const Unknown: Story = { ...mobile, render: () => <Moderator state={{ phase: "unknown" }} recovery={{ status: "unknown" }} /> };
export const Sold: Story = { ...mobile, render: () => <Moderator state={{ phase: "sold" }} /> };
export const PermissionLost: Story = { ...mobile, render: () => <Moderator state={permission} /> };
export const HistoryUnavailable: Story = { ...mobile, render: () => <Moderator state={{ phase: "running", bids: "unknown" }} /> };
export const RenewalChanged: Story = { ...mobile, render: () => <Moderator state={{ phase: "running", bids: "falling",
  blocked: { reason: "renewal", current: "$40", limit: "$25" } }} /> };
export const RoyaltyChanged: Story = { ...mobile, render: () => <Moderator state={{ phase: "winner", deadline,
  blocked: { reason: "royalty", current: "10%", limit: "5%" } }} /> };
export const HandOver: Story = { ...mobile, render: () => <Moderator state={{ phase: "winner", deadline }} /> };

const outbid = { id: "wave", name: "wave.harbor", status: "outbid" } as const;
const winner = { id: "echo", name: "echo.harbor", status: "won", deadline } as const;
const active: readonly MemberAuction[] = [outbid, winner, { id: "salt", name: "salt.harbor", status: "leading" }];
const blocked: readonly MemberAuction[] = [
  { ...outbid, blocked: { reason: "unpaid" } },
  { ...winner, blocked: { reason: "paused" } },
  { id: "reef", name: "reef.harbor", status: "leading", blocked: { reason: "paused" }, refundEligibleAt: Date.UTC(2027, 0, 9, 12, 15) },
  { id: "bay", name: "bay.harbor", status: "leading", blocked: { reason: "permission" } },
  { id: "salt", name: "salt.harbor", status: "checking" },
];
const ended: readonly MemberAuction[] = [
  { ...outbid, status: "stopped", refundPaid: "$130" },
  { ...winner, status: "expired" },
];

function Member(props: { rows: readonly MemberAuction[] }) {
  const [recovery, update] = createSignal<Recovery>({ status: "ready", revision: "initial" });
  return <NamesPage title={store("names")} onBack={() => {}}>
    <YourAuctions auctions={props.rows} recovery={recovery()} onAction={() => update({ status: "waiting" })} />
    <NamesForSale names={[{ name: "tide.harbor", price: "$60" }]} onOpen={() => {}} />
  </NamesPage>;
}

export const MemberAuctions: Story = { ...mobile, name: "Your auctions without refund history", render: () => <Member rows={active} /> };
export const OnHold: Story = { ...mobile, render: () => <Member rows={blocked} /> };
export const StoppedAndExpired: Story = { ...mobile, render: () => <Member rows={ended} /> };
export const ArabicHeld: Story = { ...arabic, render: () => <Moderator state={held} /> };
export const ArabicStart: Story = { ...arabic, render: () => <Moderator state={start} /> };
export const ArabicRelease: Story = { ...arabic, render: () => <Moderator state={{ ...release, previous: "expired" }} /> };
export const ArabicPermission: Story = { ...arabic, render: () => <Moderator state={permission} /> };
export const ArabicMember: Story = { ...arabic, render: () => <Member rows={active} /> };
export const ArabicOnHold: Story = { ...arabic, render: () => <Member rows={blocked} /> };
export const ArabicEnded: Story = { ...arabic, render: () => <Member rows={ended} /> };
