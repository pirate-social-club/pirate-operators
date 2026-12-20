import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityManagement } from "./community-management.tsx";
import type { ManagementSection } from "./management-shell.tsx";
import type { RewardOutcome, RewardSong, RewardTask } from "./reward-tasks.ts";

// Paper Screens/Community/Management (launch) and Flows/Rewards/Manage.
const FROM = { label: "From", value: "Harbor · 0x12…c4f1" };
// The review queue never says who danced.
const DANCES = [
  { id: "dance-1", song: "Harbor Lights", detail: "Review by 21 December, 09:00" },
  { id: "dance-2", song: "Midnight Waves", detail: "Review by 21 December, 12:00" },
  { id: "dance-3", song: "Harbor Lights", detail: "Review by 21 December, 14:00" },
];
const TASKS: readonly RewardTask[] = [
  {
    id: "ticket-harbor",
    kind: "ticket",
    song: "Harbor Lights",
    amount: "$1",
    rows: [
      { label: "Song", value: "Harbor Lights" },
      { label: "Drawing", value: "Tonight" },
      { label: "Tickets", value: "1" },
      { label: "Amount", value: "$1" },
      FROM,
      { label: "Fee", value: "About $0.02" },
    ],
  },
  {
    id: "prize-midnight",
    kind: "prize",
    song: "Midnight Waves",
    amount: "$120",
    rows: [
      { label: "Song", value: "Midnight Waves" },
      { label: "Prize", value: "$120" },
      { label: "Winners", value: "6" },
      { label: "To", value: FROM.value },
      { label: "Fee", value: "About $0.02" },
    ],
  },
  {
    id: "winners-low-tide",
    kind: "winners",
    song: "Low Tide",
    amount: "$80",
    winners: ["nightowl", "wavemaker", "tidewatcher", "loop"].map((name) => ({
      id: name,
      name: `${name}.pirate`,
      amount: "$20",
    })),
    unclaimed: 2,
    rows: [
      { label: "Song", value: "Low Tide" },
      { label: "Winners", value: "4" },
      { label: "Amount", value: "$80" },
      FROM,
      { label: "Fee", value: "About $0.08" },
    ],
  },
];
const SONGS: readonly RewardSong[] = [
  {
    id: "harbor-lights",
    title: "Harbor Lights",
    summary: "$8 left · ends 11 November",
    facts: [
      { label: "Left", value: "$8" },
      { label: "Ends", value: "11 November" },
      { label: "Tickets bought", value: "2" },
      { label: "Entered today", value: "4" },
      { label: "Won", value: "$0" },
    ],
  },
  { id: "midnight-waves", title: "Midnight Waves", summary: "$3 left · ends 2 December", facts: [] },
  { id: "low-tide", title: "Low Tide", summary: "Ended", facts: [] },
];

interface FixtureProps {
  section: ManagementSection | null;
  tasks?: readonly RewardTask[];
  songs?: readonly RewardSong[];
  dances?: typeof DANCES;
  outcome?: RewardOutcome | "pending";
  onPay?: (id: string) => void;
  onExit?: () => void;
}

/** Holds the lists a server would; no wallet or network runs. */
function ManagementFixture(props: FixtureProps) {
  const [section, setSection] = createSignal<ManagementSection | null>(props.section);
  const [tasks, setTasks] = createSignal(props.tasks ?? TASKS);
  const [dances, setDances] = createSignal(props.dances ?? DANCES);
  return (
    <CommunityManagement
      communityId="harbor-collective"
      communityName="Harbor Collective"
      section={section()}
      dances={dances()}
      tasks={tasks()}
      songs={props.songs ?? SONGS}
      renderDance={() => <div class="size-full bg-muted" />}
      renderReference={() => <div class="size-full bg-card" />}
      onSection={setSection}
      onVerdict={async (id) => {
        setDances((items) => items.filter((item) => item.id !== id));
      }}
      onPay={(task) => {
        props.onPay?.(task.id);
        const outcome = props.outcome ?? "done";
        if (outcome === "pending") return new Promise<RewardOutcome>(() => {});
        if (outcome === "done") setTasks((items) => items.filter((item) => item.id !== task.id));
        return Promise.resolve(outcome);
      }}
      onAddFunds={fn()}
      onExit={props.onExit ?? fn()}
    />
  );
}

const meta = {
  title: "Community/Flows/Management",
  tags: ["flow"],
  component: ManagementFixture,
  args: { section: "rewards", onPay: fn(), onExit: fn() },
  parameters: {
    layout: "fullscreen",
    viewport: {
      options: {
        managementPhone: { name: "Management phone", styles: { width: "390px", height: "844px" } },
      },
    },
    docs: {
      description: {
        component:
          "Where the community owner reviews dances and runs rewards. Lists and wallet outcomes are simulated.",
      },
    },
  },
} satisfies Meta<typeof ManagementFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Rewards: Story = {};
export const RewardsPhone: Story = { globals: { viewport: { value: "managementPhone" } } };
export const NothingToDo: Story = { args: { tasks: [] } };
export const NoRewards: Story = { args: { tasks: [], songs: [] } };
export const QueueDesktop: Story = { args: { section: "queue" } };
export const QueueEmpty: Story = { args: { section: "queue", dances: [] } };

export const SectionsPhone: Story = {
  args: { section: null },
  globals: { viewport: { value: "managementPhone" } },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /Rewards/ }));
    await expect(await canvas.findByRole("heading", { name: "To do" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Back" }));
    await userEvent.click(await canvas.findByRole("button", { name: "Close management" }));
    await expect(args.onExit).toHaveBeenCalledOnce();
  },
};

export const PassDance: Story = {
  args: { section: "queue" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /09:00/ }));
    await userEvent.click(await canvas.findByRole("button", { name: "Pass" }));
    await expect(await canvas.findByRole("button", { name: /12:00/ })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /09:00/ })).not.toBeInTheDocument();
  },
};

export const BuyTicket: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await expect(await page.findByRole("heading", { name: "Ticket bought" })).toBeVisible();
    await expect(args.onPay).toHaveBeenCalledOnce();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(canvas.queryByRole("button", { name: /Buy today's ticket/ })).not.toBeInTheDocument();
  },
};

/** Everyone listed is paid by one approval. */
export const PayWinnersPhone: Story = {
  globals: { viewport: { value: "managementPhone" } },
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await userEvent.click(await page.findByRole("button", { name: "Next" }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $80" }));
    await expect(await page.findByText("$80 sent to 4 people.")).toBeVisible();
    await expect(args.onPay).toHaveBeenCalledOnce();
  },
};

export const Sending: Story = {
  args: { outcome: "pending" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await expect(await page.findByRole("heading", { name: "Sending $1" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Pay $1" })).not.toBeInTheDocument();
  },
};

export const NotEnough: Story = {
  args: { outcome: "not_enough" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await expect(await page.findByRole("button", { name: "Add USDC" })).toBeVisible();
  },
};

/** A payment that may have gone out never offers a second Pay. */
export const Uncertain: Story = {
  args: { outcome: "uncertain" },
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await expect(await page.findByRole("heading", { name: "We can't tell if it sent" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Pay $1" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByRole("button", { name: /Checking payment/ })).toBeDisabled();
    await expect(args.onPay).toHaveBeenCalledOnce();
  },
};

/** Leaving while it sends does not open a second payment either. */
export const LeaveWhileSending: Story = {
  args: { outcome: "pending" },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await page.findByRole("heading", { name: "Sending $1" });
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await expect(await page.findByRole("button", { name: /Checking payment/ })).toBeDisabled();
  },
};

/** Cancelling in the wallet returns to Review, where paying again is safe. */
export const CancelledInWallet: Story = {
  args: { outcome: "cancelled" },
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await expect(args.onPay).toHaveBeenCalledOnce();
    await expect(await page.findByRole("button", { name: "Pay $1" })).toBeEnabled();
  },
};

export const ReviewDance: Story = {
  args: { section: "queue" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /09:00/ }));
    await expect(await canvas.findByRole("button", { name: "Fail" })).toBeEnabled();
  },
};

export const Winners: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /Pay winners/ }));
    await expect(await canvas.findByText("2 haven't claimed yet.")).toBeVisible();
  },
};
