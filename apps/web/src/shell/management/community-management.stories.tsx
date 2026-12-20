import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityManagement } from "./community-management.tsx";
import type { CommunitySettings } from "./community-settings.ts";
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

const SETTINGS: CommunitySettings = {
  profile: { name: "Harbor Collective", description: "Sea songs, sung badly and together." },
  links: [
    { id: "songbook", name: "Songbook", url: "https://harbor.example/songbook" },
    { id: "instagram", name: "Instagram", url: "https://instagram.com/harborsongs" },
  ],
  address: { main: "harbor.club" },
  connections: { elevenlabs: true, storage: true, telegram: "@harborbot" },
  hiddenPosts: [{ id: "thread", title: "Weekly listening thread", detail: "Hidden 20 December" }],
};

interface FixtureProps {
  section: ManagementSection | null;
  outcome?: RewardOutcome;
  onPay?: (id: string) => void;
  onExit?: () => void;
}

/** Holds the lists a server would; no wallet or network runs. */
function ManagementFixture(props: FixtureProps) {
  const [section, setSection] = createSignal<ManagementSection | null>(props.section);
  const [tasks, setTasks] = createSignal(TASKS);
  const [dances, setDances] = createSignal(DANCES);
  const [settings, setSettings] = createSignal(SETTINGS);
  const change = async (next: (current: CommunitySettings) => Partial<CommunitySettings>) => {
    setSettings((current) => ({ ...current, ...next(current) }));
    return null;
  };
  return (
    <CommunityManagement
      communityId="harbor-collective"
      settings={settings()}
      actions={{
        saveProfile: ({ name, description }) =>
          change((now) => ({ profile: { ...now.profile, name, description } })),
        saveLink: (link) =>
          change(({ links }) => ({
            links: link.id
              ? links.map((item) => (item.id === link.id ? { ...item, ...link } : item))
              : [...links, { ...link, id: link.url }],
          })),
        removeLink: (id) => change(({ links }) => ({ links: links.filter((item) => item.id !== id) })),
        checkConnection: async () => null,
        replaceKey: async (_id, key) =>
          key === "sk_without_alignment"
            ? "That key needs Forced Alignment. Turn it on in ElevenLabs."
            : null,
        disconnectTelegram: () =>
          change(({ connections }) => ({ connections: { ...connections, telegram: undefined } })),
        restorePost: (id) =>
          change(({ hiddenPosts }) => ({ hiddenPosts: hiddenPosts.filter((item) => item.id !== id) })),
        openAddress: fn(),
      }}
      section={section()}
      dances={dances()}
      tasks={tasks()}
      songs={SONGS}
      renderDance={() => <div class="size-full bg-muted" />}
      renderReference={() => <div class="size-full bg-card" />}
      onSection={setSection}
      onVerdict={async (id) => {
        setDances((items) => items.filter((item) => item.id !== id));
      }}
      onPay={(task) => {
        props.onPay?.(task.id);
        const outcome = props.outcome ?? "done";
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
    docs: {
      description: {
        component:
          "Where the community owner moderates, runs rewards and changes what setup chose. Lists, saves and wallet outcomes are simulated.",
      },
    },
  },
} satisfies Meta<typeof ManagementFixture>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Queue: Story = {
  args: { section: "queue" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: /09:00/ }));
    await userEvent.click(await canvas.findByRole("button", { name: "Pass" }));
    await expect(await canvas.findByRole("button", { name: /12:00/ })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: /09:00/ })).not.toBeInTheDocument();
  },
};

export const Rewards: Story = {};

/** Everyone listed is paid by one approval. */
export const PayWinners: Story = {
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await userEvent.click(await page.findByRole("button", { name: "Next" }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $80" }));
    await expect(await page.findByText("$80 sent to 4 people.")).toBeVisible();
    await expect(args.onPay).toHaveBeenCalledOnce();
  },
};

/** A payment that may have gone out cannot be paid again. */
export const PaymentUncertain: Story = {
  args: { outcome: "uncertain" },
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(page.getByRole("button", { name: /Buy today's ticket/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $1" }));
    await expect(await page.findByRole("heading", { name: "We can't tell if it sent" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByRole("button", { name: /Checking payment/ })).toBeDisabled();
    await expect(args.onPay).toHaveBeenCalledOnce();
  },
};

export const Profile: Story = {
  args: { section: "profile" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const name = canvas.getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Enter a name.");
    await userEvent.type(name, "Harbor Singers");
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByText("Saved")).toBeVisible();
  },
};

export const Links: Story = {
  args: { section: "links" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Add a link" }));
    await userEvent.type(await canvas.findByRole("textbox", { name: "Name" }), "Shop");
    const address = canvas.getByRole("textbox", { name: "Address" });
    await userEvent.type(address, "javascript:alert(1)");
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Enter a web address");
    await userEvent.clear(address);
    await userEvent.type(address, "shop.harbor.example");
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByRole("button", { name: /Shop/ })).toBeVisible();
  },
};

export const ReplaceKey: Story = {
  args: { section: "elevenlabs" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Replace key" }));
    await userEvent.type(await canvas.findByLabelText("ElevenLabs key"), "sk_without_alignment");
    await userEvent.click(canvas.getByRole("button", { name: "Save" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent("needs Forced Alignment");
    await expect(canvas.getByLabelText("ElevenLabs key")).toHaveValue("");
  },
};
