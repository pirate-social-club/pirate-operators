import { createSignal, untrack } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { CommunityPageShell } from "../reference/community-page-shell.tsx";
import { CommunityManagement } from "./community-management.tsx";
import type { CommunitySettings } from "./community-settings.ts";
import type { TriviaConnection } from "./trivia-settings.tsx";
import type { ManagementSection } from "./management-shell.tsx";
import type { RewardOutcome } from "./reward-tasks.ts";
import {
  ACCOUNTS,
  DANCES,
  MONEY_TASKS,
  PAST,
  SETTINGS,
  SONGS,
  tasks as taskFixtures,
} from "./community-management.fixtures.ts";

// Paper Screens/Community/Management (C84-0) and Flows/Rewards/Manage (a1JRE).
type ListState = "ready" | "loading" | "failed" | "empty";

interface FixtureProps {
  section: ManagementSection | null;
  trivia?: "ready" | "restricted" | "depleted" | "declined" | "daily" | "failed" | "removed" | "uncapped" | "unknown" | "genius" | "save";
  queue?: ListState;
  rewards?: ListState;
  verdict?: "saved" | "saving" | "failed" | "already_reviewed";
  outcome?: RewardOutcome;
  oneAtATime?: boolean;
  /** Money to look after blocks the payments. */
  money?: boolean;
  /** How answering for an outside payment ends. */
  answer?: "short" | "unrecorded";
  /** A payment was set up and never approved. */
  unfinished?: boolean;
  /** A payment that may be out. */
  checking?: boolean;
  /** What looking for it answers. */
  found?: RewardOutcome;
  /** Another task's payment is still open. */
  blocked?: boolean;
  /** Cancelling never answers, to hold the screen while it is out. */
  slow?: boolean;
  /** Some recordings behind the queue have been removed. */
  someGone?: boolean;
  onPay?: (id: string) => void;
  onExit?: () => void;
}

/** Holds the lists a server would; no wallet or network runs. */
function ManagementFixture(props: FixtureProps) {
  const start = untrack(() => ({
    section: props.section,
    queue: props.queue ?? "ready",
    rewards: props.rewards ?? "ready",
    oneAtATime: props.oneAtATime,
    money: props.money,
    unfinished: props.unfinished,
    checking: props.checking,
    blocked: props.blocked,
  }));
  const startingTasks = () => {
    if (start.money) return [];
    const all = taskFixtures(start.oneAtATime);
    if (!start.unfinished && !start.checking && !start.blocked) return all;
    return all.flatMap((task) => {
      if (task.kind !== "winners") return [];
      if (start.blocked) return [{ ...task, id: "yesterday", amount: "$40", open: { declined: true } }, task];
      return [{ ...task, ...(start.checking ? { checking: true } : { open: {} }) }];
    });
  };
  const [section, setSection] = createSignal<ManagementSection | null>(start.section);
  const [queue, setQueue] = createSignal<ListState>(start.queue);
  const [rewards, setRewards] = createSignal<ListState>(start.rewards);
  const [tasks, setTasks] = createSignal(untrack(startingTasks));
  const [dances, setDances] = createSignal(DANCES);
  const [refreshed, setRefreshed] = createSignal(false);
  const [preferences, setPreferences] = createSignal<Parameters<TriviaConnection["save"]>[0]>({
    model: "openai/gpt-6.3-astra", dailyCents: 100, prepared: [],
  });
  const trivia = (): TriviaConnection | undefined => !props.trivia ? undefined : {
    ...preferences(),
    modelName: "GPT-6.3 Astra · Low",
    check: props.trivia === "declined" && !refreshed() ? null : {
      allowanceCents: props.trivia === "uncapped" || props.trivia === "unknown" ? null : 620,
      balanceCents: props.trivia === "restricted" || props.trivia === "unknown" ? null : refreshed() ? 310 : props.trivia === "depleted" ? 0 : 1840,
      models: [
        ...(props.trivia === "removed" ? [] : [{ id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra · Low", maxCents: 72, recommended: true }]),
        { id: "mistralai/mistral-5-flash", name: "Mistral 5 Flash", maxCents: 1 },
        { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214", maxCents: 2 },
      ],
    },
    checked: refreshed() ? "Checked just now" : "Checked 5 minutes ago",
    spentCents: props.trivia === "daily" ? 100 : 12,
    songs: props.trivia === "daily" ? 20 : 3,
    geniusConnected: props.trivia !== "genius",
    refresh: async () => {
      if (props.trivia === "failed") throw new Error("Fixture offline");
      setRefreshed(true);
    },
    save: async next => {
      if (props.trivia === "save") throw new Error("Fixture refused");
      setPreferences(next);
    },
  };
  const [settings, setSettings] = createSignal<CommunitySettings>(SETTINGS);
  const change = async (next: (current: CommunitySettings) => Partial<CommunitySettings>) => {
    setSettings((current) => ({ ...current, ...next(current) }));
    return null;
  };
  const listState = (state: ListState) => (state === "empty" ? "ready" : state);
  return (
    <CommunityManagement
      communityId="harbor-collective"
      settings={settings()}
      trivia={trivia()}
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
      dances={queue() === "empty" ? [] : dances()}
      queue={{
        state: listState(queue()),
        someGone: props.someGone,
        onRetry: () => setQueue("ready"),
        onLoadMore: queue() === "empty" ? undefined : fn(),
      }}
      tasks={rewards() === "empty" ? [] : tasks()}
      songs={rewards() === "empty" ? [] : SONGS}
      rewards={{
        state: listState(rewards()),
        drawing: "Closes 18:00",
        past: rewards() === "empty" ? [] : PAST,
        onRetry: () => setRewards("ready"),
      }}
      testMoney
      money={
        start.money
          ? {
              tasks: MONEY_TASKS,
              balance: "$40",
              onCheckTransaction: async (transaction) =>
                transaction.includes("missing") ? null : { added: "$50", balance: "$90" },
              onAnswer: async (_id, forWinner) => (forWinner ? (props.answer ?? "unrecorded") : "cleared"),
            }
          : undefined
      }
      payments={{
        accounts: ACCOUNTS,
        onPay: (task) => {
          props.onPay?.(task.id);
          const outcome = props.outcome ?? "done";
          if (outcome === "done") setTasks((items) => items.filter((item) => item.id !== task.id));
          return Promise.resolve(outcome);
        },
        onCheck: async () => props.found ?? "uncertain",
        onCancel: async (task) => {
          if (props.slow) await new Promise(() => {});
          setTasks((items) =>
            items.map((item) => (item.id === task.id ? { ...item, open: undefined } : item)),
          );
        },
      }}
      renderDance={() => <div class="size-full bg-muted" />}
      renderReference={() => <div class="size-full bg-card" />}
      onSection={setSection}
      onVerdict={async (id) => {
        if (props.verdict === "saving") await new Promise(() => {});
        if (props.verdict === "failed") throw new Error("not saved");
        setDances((items) => items.filter((item) => item.id !== id));
        return props.verdict === "already_reviewed" ? "already_reviewed" : undefined;
      }}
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

/** Payment screens sit outside the canvas, on the phone's full screen or in a dialog. */
const whole = (canvasElement: HTMLElement) => within(canvasElement.ownerDocument.body);

export const Queue: Story = {
  args: { section: "queue" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /09:00/ }));
    await userEvent.click(await page.findByRole("button", { name: "Read all" }));
    await expect(await page.findByText("Judge 0:00 to 0:30. No count-in needed.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await userEvent.click(await page.findByRole("button", { name: "Pass" }));
    await expect(await page.findByRole("button", { name: /12:00/ })).toBeVisible();
    await expect(page.queryByRole("button", { name: /09:00/ })).not.toBeInTheDocument();
  },
};

export const DanceNotSaved: Story = {
  args: { section: "queue", verdict: "failed" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /09:00/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pass" }));
    await expect(await page.findByRole("alert")).toHaveTextContent("Couldn’t save. Choose again.");
    await expect(page.getByRole("button", { name: "Pass" })).toBeEnabled();
  },
};

export const DanceAlreadyReviewed: Story = {
  args: { section: "queue", verdict: "already_reviewed" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /09:00/ }));
    await userEvent.click(await page.findByRole("button", { name: "Not passed" }));
    await expect(await page.findByRole("heading", { name: "Already reviewed" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Back to queue" }));
    await expect(await page.findByRole("button", { name: /12:00/ })).toBeVisible();
  },
};

export const QueueSomeGone: Story = { args: { section: "queue", someGone: true } };

export const QueueEmpty: Story = { args: { section: "queue", queue: "empty" } };

export const QueueLoading: Story = { args: { section: "queue", queue: "loading" } };

export const QueueCouldNotLoad: Story = {
  args: { section: "queue", queue: "failed" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await expect(await page.findByRole("button", { name: /09:00/ })).toBeVisible();
  },
};

// Archived: buying tickets and collecting a prize by hand, and the Rewards page they
// start from. Nobody plans to build these pages; after launch rewards run by themselves.
export const Rewards: Story = { name: "Rewards (archived)" };

export const RewardsEmpty: Story = { name: "Rewards empty (archived)", args: { rewards: "empty" } };

export const RewardsLoading: Story = { name: "Rewards loading (archived)", args: { rewards: "loading" } };

export const RewardsCouldNotLoad: Story = {
  name: "Rewards could not load (archived)",
  args: { rewards: "failed" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Try again" }));
    await expect(await page.findByRole("button", { name: /Pay winners/ })).toBeVisible();
  },
};

export const BuyTickets: Story = {
  name: "Buy tickets (archived)",
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Buy today’s tickets/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $3" }));
    await expect(await page.findByText("3 tickets for today’s drawing.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByRole("button", { name: /Collect prize/ })).toBeVisible();
    await expect(page.queryByRole("button", { name: /Buy today’s tickets/ })).not.toBeInTheDocument();
  },
};

export const NotEnoughMoney: Story = {
  name: "Not enough money (archived)",
  args: { outcome: "not_enough" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Buy today’s tickets/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $3" }));
    await userEvent.click(await page.findByRole("button", { name: "Add USDC" }));
    await expect(await page.findByText("Send USDC on Base to the ticket wallet.")).toBeVisible();
    // The page beneath has its own Back; the payment's comes after it.
    await userEvent.click(page.getAllByRole("button", { name: "Back" }).at(-1)!);
    await expect(await page.findByRole("button", { name: "Pay $3" })).toBeEnabled();
  },
};

export const CollectPrize: Story = {
  name: "Collect prize (archived)",
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Collect prize/ }));
    await userEvent.click(await page.findByRole("button", { name: "Collect $120" }));
    await expect(await page.findByRole("heading", { name: "Collected" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Add prize money" }));
    await expect(await page.findByText("Send prize money to this address.")).toBeVisible();
    // Focused so that it is read out, with no box round the words.
    // A phone hides the heading, and the component tests have no screen.
    if (!globalThis.matchMedia?.("(min-width: 48rem)").matches) return;
    const heading = page.getByRole("heading", { name: "Prize money" }).firstElementChild!;
    await expect(heading).toHaveFocus();
    await expect(getComputedStyle(heading).outlineStyle).toBe("none");
  },
};

/** Everyone ready is paid by one approval. */
export const PayWinners: Story = {
  play: async ({ canvasElement, args }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await userEvent.click(await page.findByRole("button", { name: "Review $60" }));
    await userEvent.click(await page.findByRole("button", { name: "Approve in wallet" }));
    await expect(await page.findByText("$60 sent to 2 people.")).toBeVisible();
    // The outcome is focused so that it is read out, with no box round the word.
    const outcome = page.getByRole("heading", { name: "Paid" }).firstElementChild!;
    await expect(outcome).toHaveFocus();
    await expect(getComputedStyle(outcome).outlineStyle).toBe("none");
    await expect(args.onPay).toHaveBeenCalledOnce();
  },
};

/** When one payment cannot cover everyone, each ready person is paid on their own. */
export const PayOneAtATime: Story = {
  args: { oneAtATime: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay nightowl.pirate" }));
    await userEvent.click(await page.findByRole("button", { name: "Approve in wallet" }));
    await expect(await page.findByText("$30 sent to 1 person.")).toBeVisible();
  },
};

/** A payment that may have gone out cannot be paid again. */
export const PaymentUncertain: Story = {
  name: "Payment uncertain (archived)",
  args: { outcome: "uncertain" },
  play: async ({ canvasElement, args }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Buy today’s tickets/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay $3" }));
    await expect(await page.findByRole("heading", { name: "Checking this payment" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Pay $3" })).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Close" }));
    await userEvent.click(await page.findByRole("button", { name: /Checking payment/ }));
    await expect(await page.findByRole("heading", { name: "Checking this payment" })).toBeVisible();
    await expect(page.queryByRole("button", { name: "Pay $3" })).not.toBeInTheDocument();
    await expect(args.onPay).toHaveBeenCalledOnce();
  },
};

export const MoneyToDo: Story = {
  name: "Money to do (archived)",
  args: { money: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Add gas/ }));
    await expect(
      await page.findByText("Send test ETH on MegaETH testnet to the payout account."),
    ).toBeVisible();
  },
};

export const AddPrizeMoney: Story = {
  args: { money: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Add prize money/ }));
    await expect(await page.findByText("Test USDm on MegaETH testnet")).toBeVisible();
    await userEvent.type(page.getByRole("textbox"), "0x7b3e9c41d2a8");
    await userEvent.click(page.getByRole("button", { name: "Check" }));
    await expect(await page.findByRole("heading", { name: "Added $50" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByRole("button", { name: /Add gas/ })).toBeVisible();
  },
};

export const PrizeMoneyNotFound: Story = {
  args: { money: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Add prize money/ }));
    await userEvent.type(await page.findByRole("textbox"), "0xmissing");
    await userEvent.click(page.getByRole("button", { name: "Check" }));
    await expect(await page.findByRole("alert")).toHaveTextContent("Not found. It can take 10 minutes");
  },
};

export const CheckPayment: Story = {
  args: { money: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Check a payment/ }));
    await userEvent.click(await page.findByRole("button", { name: "Yes" }));
    await expect(await page.findByRole("heading", { name: "Don’t pay this person again" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect(await page.findByRole("button", { name: /Add gas/ })).toBeVisible();
  },
};

export const CheckPaymentNeedsMoney: Story = {
  args: { money: true, answer: "short" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Check a payment/ }));
    await userEvent.click(await page.findByRole("button", { name: "Yes" }));
    await expect(await page.findByRole("alert")).toHaveTextContent("Add prize money first.");
    await userEvent.click(page.getByRole("button", { name: "Add prize money" }));
    await expect(await page.findByText("Send prize money to this address.")).toBeVisible();
  },
};

export const FinishPayment: Story = {
  args: { unfinished: true },
  play: async ({ canvasElement, args }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Finish a payment/ }));
    await expect(await page.findByRole("button", { name: "Approve in wallet" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect(await page.findByRole("button", { name: /Pay winners/ })).toBeVisible();
    await expect(args.onPay).not.toHaveBeenCalled();
  },
};

/** A dialog is left by its X, a phone page by Back. */
async function closePayment(page: ReturnType<typeof whole>) {
  await userEvent.click(page.queryByRole("button", { name: "Close" }) ?? page.getAllByRole("button", { name: "Back" }).at(-1)!);
}

/** A declined payment for one person keeps that person the only one on offer. */
export const OneAtATimeUnfinished: Story = {
  args: { oneAtATime: true, outcome: "cancelled" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay nightowl.pirate" }));
    await userEvent.click(await page.findByRole("button", { name: "Approve in wallet" }));
    await expect(await page.findByText("Couldn’t confirm the payment. Check your wallet before you pay again.")).toBeVisible();
    await closePayment(page);
    await expect(await page.findByRole("button", { name: "Finish" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Pay wavemaker.pirate" })).toBeDisabled();
  },
};

export const OneAtATimeUnclear: Story = {
  args: { oneAtATime: true, outcome: "uncertain" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pay nightowl.pirate" }));
    await userEvent.click(await page.findByRole("button", { name: "Approve in wallet" }));
    await expect(await page.findByRole("heading", { name: "Checking this payment" })).toBeVisible();
    await closePayment(page);
    await expect(await page.findByRole("button", { name: "Check" })).toBeVisible();
  },
};

export const PaymentBlocked: Story = {
  args: { blocked: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await expect(await page.findByText("Finish the other payment first.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Review $60" })).toBeDisabled();
  },
};

/** It looks for the payment by itself; only cancelling is left to do. */
export const StillChecking: Story = {
  args: { checking: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await expect(await page.findByRole("heading", { name: "Checking this payment" })).toBeVisible();
    await expect(page.queryByRole("button", { name: /^(Check|Send) again$/ })).not.toBeInTheDocument();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
  },
};

/** The check stopped with a reason. It goes on quietly behind this screen. */
export const CheckStopped: Story = {
  args: { checking: true, found: "wrong_account" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Pay winners/ }));
    await expect(await page.findByRole("heading", { name: "Couldn’t confirm the payment" })).toBeVisible();
    await expect(page.getByText("Wrong account. Open the payout account in your wallet.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
  },
};

export const Cancelling: Story = {
  args: { unfinished: true, slow: true },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Finish a payment/ }));
    await userEvent.click(await page.findByRole("button", { name: "Cancel" }));
    await expect(await page.findByRole("button", { name: "Approve in wallet" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeDisabled();
  },
};

export const OpenPaymentWrongAccount: Story = {
  args: { unfinished: true, outcome: "wrong_account" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Finish a payment/ }));
    await userEvent.click(await page.findByRole("button", { name: "Approve in wallet" }));
    await expect(await page.findByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
  },
};

export const OpenPaymentNotEnough: Story = {
  args: { unfinished: true, outcome: "not_enough" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /Finish a payment/ }));
    await userEvent.click(await page.findByRole("button", { name: "Approve in wallet" }));
    await expect(await page.findByRole("button", { name: "Add prize money" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel" })).toBeEnabled();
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

/** The community page's More menu, where the owner gets in. */
export const ManageFromMore: Story = {
  render: () => (
    <CommunityPageShell
      community={{ id: "harbor-collective", name: "Harbor Collective", posts: [] }}
      onManage={fn()}
      manageCount="3"
      onRewards={fn()}
    />
  ),
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    // One trigger is the phone's sheet, one the computer's menu; CSS shows one.
    await userEvent.click(page.getAllByRole("button", { name: "More community options" }).at(-1)!);
    await expect(await page.findByText("Manage")).toBeInTheDocument();
    await expect(page.getByText("Rewards")).toBeInTheDocument();
  },
};

export const Sections: Story = {
  args: { section: null },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await expect(page.getAllByText("Hidden posts")[0]).toBeVisible();
    await expect(page.getAllByText("Telegram")[0]).toBeVisible();
  },
};

export const DanceSaving: Story = {
  args: { section: "queue", verdict: "saving" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: /09:00/ }));
    await userEvent.click(await page.findByRole("button", { name: "Pass" }));
    await expect(await page.findByText("Saving… You can leave.")).toBeVisible();
  },
};

export const HiddenPosts: Story = {
  args: { section: "hidden" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByRole("button", { name: "Restore Weekly listening thread" })).toBeVisible();
  },
};

export const Address: Story = {
  args: { section: "address" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByText("Main address")).toBeVisible();
  },
};

export const ElevenLabs: Story = {
  args: { section: "elevenlabs" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByRole("button", { name: "Check key" })).toBeVisible();
  },
};

export const Storage: Story = {
  args: { section: "storage" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByRole("button", { name: "Check storage" })).toBeVisible();
  },
};

export const Telegram: Story = {
  args: { section: "telegram" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByRole("button", { name: "Disconnect" })).toBeVisible();
  },
};
export const SongTrivia: Story = {
  args: { section: "trivia", trivia: "ready" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await expect(page.getByText("$6.20")).toBeVisible();
    await expect(page.getByText("$18.40")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    await expect(await page.findByText("Checked just now")).toBeVisible();
    await expect(page.getAllByText("$3.10")).toHaveLength(2);
    await expect(page.getByText("Key $3.10")).toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Edit model and limit" }));
    await userEvent.click(await page.findByRole("button", { name: "Model, GPT-6.3 Astra · Low" }));
    await userEvent.type(await page.findByRole("textbox", { name: "Search models" }), "mistral");
    await userEvent.click(await page.findByRole("button", { name: /Mistral 5 Flash/ }));
    const limit = page.getByRole("textbox", { name: "Daily limit (USD)" });
    await userEvent.clear(limit);
    await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await userEvent.type(limit, "2");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect(await page.findByText("Mistral 5 Flash")).toBeVisible();
    await expect(page.getByText("$0.12 of $2.00")).toBeVisible();
  },
};

export const TriviaPreparedLanguages: Story = {
  args: { section: "trivia", trivia: "ready" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    const edit = () => userEvent.click(page.getByRole("button", { name: "Edit model and limit" }));
    await expect(page.getByText("English only")).toBeVisible();
    await edit();
    await userEvent.click(await page.findByText("Prepared languages"));
    const choices = page.getAllByRole("checkbox");
    await expect(choices).toHaveLength(4);
    for (const [i, name] of ["Spanish", "Russian", "Simplified Chinese", "Japanese"].entries()) {
      await expect(choices[i]).toHaveAccessibleName(name);
      await expect(choices[i]).not.toBeChecked();
    }
    for (const choice of choices.slice(0, 3)) await userEvent.click(choice);
    await expect(choices[3]).toBeDisabled();
    await userEvent.click(choices[2]);
    await userEvent.click(choices[3]);
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect(await page.findByText("English, Spanish, Russian, Japanese")).toBeVisible();
    await edit();
    await userEvent.click(await page.findByText("Prepared languages"));
    await expect(page.getByRole("checkbox", { name: "Japanese" })).toBeChecked();
    await userEvent.click(page.getByRole("checkbox", { name: "Japanese" }));
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await expect(await page.findByText("English, Spanish, Russian, Japanese")).toBeVisible();
  },
};

export const TriviaKeyOnly: Story = {
  args: { section: "trivia", trivia: "restricted" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByText("Key allowance left")).toBeVisible();
    await expect(whole(canvasElement).queryByText("Account balance")).toBeNull();
  },
};
export const TriviaDeclined: Story = {
  args: { section: "trivia", trivia: "declined" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await expect(page.getByText("Key declined")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    await expect(await page.findByText("Checked just now")).toBeVisible();
  },
};
export const TriviaDepleted: Story = {
  args: { section: "trivia", trivia: "depleted" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await expect(page.getByRole("link", { name: "Add credits on OpenRouter" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Edit model and limit" }));
    const limit = await page.findByRole("textbox", { name: "Daily limit (USD)" });
    await userEvent.clear(limit);
    await userEvent.type(limit, "0.75");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));
    await expect(await page.findByText("$0.12 of $0.75")).toBeVisible();
  },
};
export const TriviaDailyLimit: Story = {
  args: { section: "trivia", trivia: "daily" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByText(/Daily limit reached/)).toBeVisible();
  },
};
export const TriviaRefreshFailure: Story = {
  args: { section: "trivia", trivia: "failed" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Refresh" }));
    await expect(await page.findByText(/Couldn’t refresh/)).toBeVisible();
    await expect(page.getByText("Checked 5 minutes ago")).toBeVisible();
    await expect(page.getByText("$6.20")).toBeVisible();
  },
};
export const TriviaPhoneList: Story = {
  args: { section: null, trivia: "ready" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getAllByText("Key $6.20").some(node => node.closest("button"))).toBe(true);
  },
};
export const TriviaGeniusDisconnected: Story = {
  args: { section: "trivia", trivia: "genius" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByText(/Reconnect Genius/)).toBeVisible();
  },
};
export const TriviaUncapped: Story = {
  args: { section: "trivia", trivia: "uncapped" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByText("Account $18.40")).toBeInTheDocument();
  },
};
export const TriviaUnreported: Story = {
  args: { section: "trivia", trivia: "unknown" },
  play: async ({ canvasElement }) => {
    await expect(whole(canvasElement).getByText("Unavailable")).toBeVisible();
  },
};
export const TriviaModelRemoved: Story = {
  args: { section: "trivia", trivia: "removed" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Choose another model" }));
    await userEvent.click(await page.findByRole("button", { name: "Model, Choose a model" }));
    await userEvent.click(await page.findByRole("button", { name: /Mistral 5 Flash/ }));
    await userEvent.click(await page.findByRole("button", { name: "Save changes" }));
    await expect(await page.findByText("Mistral 5 Flash")).toBeVisible();
  },
};
export const TriviaSaveFailure: Story = {
  args: { section: "trivia", trivia: "save" },
  play: async ({ canvasElement }) => {
    const page = whole(canvasElement);
    await userEvent.click(page.getByRole("button", { name: "Edit model and limit" }));
    await userEvent.click(await page.findByRole("button", { name: "Save changes" }));
    await expect(await page.findByText(/Couldn’t save these changes/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Save changes" })).toBeEnabled();
  },
};
