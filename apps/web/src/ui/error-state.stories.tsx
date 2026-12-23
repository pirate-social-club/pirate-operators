import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { ErrorState, StatusCard } from "./error-state.tsx";

const meta = {
  title: "Components/Feedback/ErrorState",
  tags: ["part"],
  component: ErrorState,
  args: {
    title: "Something went wrong",
    description: "The requested change could not be completed.",
    tone: "retryable",
    error: true,
    primaryAction: { label: "Try again", onClick: fn() },
  },
  parameters: {
    layout: "centered",
    docs: {
      description: {
        component:
          "Content-only error state. Route shells own the page header, exit control and footer actions; inline pages such as Wallet may render the actions here.",
      },
    },
  },
} satisfies Meta<typeof ErrorState>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Retryable: Story = {};

export const Blocked: Story = {
  args: {
    title: "Sign in required",
    description: "Sign in again to continue.",
    tone: "blocked",
    primaryAction: { label: "Sign in again", href: "/wallet" },
  },
};

export const Resumable: Story = {
  args: {
    title: "Recording paused",
    description: "Your recording is saved. Resume when you are ready.",
    tone: "resumable",
    status: "Paused for this session.",
    primaryAction: { label: "Resume", onClick: fn() },
    secondaryAction: { label: "Leave", onClick: fn() },
  },
};

export const Waiting: Story = {
  args: {
    title: "Checking the address",
    description: "You can leave. We'll keep checking.",
    tone: "waiting",
    error: false,
    primaryAction: undefined,
  },
};

export const Uncertain: Story = {
  args: {
    title: "We can't tell if it sent",
    description:
      "Your wallet didn't answer. We're looking on chain. Don't send again yet.",
    tone: "uncertain",
    error: false,
    primaryAction: undefined,
  },
};

export const Held: Story = {
  args: {
    title: "5.00 test USDm is held for you",
    description: "We couldn't complete this claim.",
    tone: "held",
    error: false,
    primaryAction: undefined,
    secondaryAction: { label: "Contact support", onClick: fn() },
  },
};

export const Failed: Story = {
  args: {
    title: "Your request did not complete",
    description:
      "This request ended without the name. You can ask for a different one.",
    tone: "failed",
    error: true,
    primaryAction: { label: "Choose another name", onClick: fn() },
  },
};

export const Recoverable: Story = {
  args: {
    title: "The records don't match",
    description:
      "We read the name on chain a moment ago. One record is different from the update you were given.",
    tone: "recoverable",
    error: true,
    primaryAction: { label: "Check again", onClick: fn() },
    secondaryAction: { label: "Show the update", onClick: fn() },
  },
};

export const Done: Story = {
  args: {
    title: "Sent",
    description: "5.00 test USDm sent.",
    tone: "done",
    error: false,
    primaryAction: { label: "Done", onClick: fn() },
  },
};

/** Paper Patterns/States/PageStates: nothing to do is one line and a calm mark. */
export const PageNothingYet: Story = {
  name: "Page, nothing yet",
  args: {
    page: true,
    title: "Nothing yet",
    description: undefined,
    tone: "calm",
    error: false,
    primaryAction: undefined,
  },
};

export const PageCouldNotLoad: Story = {
  name: "Page, couldn't load",
  args: {
    page: true,
    title: "Couldn’t load songs",
    description: undefined,
    tone: "failed",
    primaryAction: { label: "Try again", onClick: fn() },
  },
};

export const PageSignIn: Story = {
  name: "Page, you can fix it",
  args: {
    page: true,
    title: "Sign in to see this",
    description: undefined,
    tone: "recoverable",
    error: false,
    primaryAction: { label: "Sign in", onClick: fn() },
  },
};

export const PageNotPassed: Story = {
  name: "Page, didn't pass",
  args: {
    page: true,
    title: "Your dance didn’t pass",
    description: undefined,
    tone: "calm",
    error: false,
    primaryAction: { label: "Try again", onClick: fn() },
  },
};

export const PageUnconfirmed: Story = {
  name: "Page, couldn't confirm",
  args: {
    page: true,
    title: "Couldn’t confirm it",
    description: undefined,
    tone: "uncertain",
    error: false,
    primaryAction: { label: "Check again", onClick: fn() },
  },
};

/** A settings page holding several states uses cards with no mark. */
export const PageCard: Story = {
  render: () => (
    <div class="w-[34rem] max-w-full">
      <StatusCard
        subject="harbor"
        title="Only part of the update is there"
        description="Read 5 minutes ago. These are still missing. Before publishing again, check that no earlier send is still on its way."
        secondaryAction={{ label: "See the update", onClick: fn() }}
        primaryAction={{ label: "Check again", onClick: fn() }}
      >
        <ul class="flex flex-col divide-y divide-border-soft rounded-lg bg-background font-mono text-sm">
          {[
            ["DS", "41172 13 2 9f2c…3a1c"],
            ["GLUE", "ns1.harbor. 203.0.113.7"],
          ].map(([kind, value]) => (
            <li class="flex gap-4 px-3 py-2.5">
              <span class="font-sans font-semibold text-destructive-text">Missing</span>
              <span class="font-sans font-semibold text-muted-foreground">{kind}</span>
              <span class="min-w-0 break-words">{value}</span>
            </li>
          ))}
        </ul>
      </StatusCard>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const card = within(canvasElement);
    await expect(card.getByRole("heading", { name: "Only part of the update is there" })).toBeVisible();
    await expect(card.getAllByRole("button").at(-1)).toHaveTextContent("Check again");
    await expect(canvasElement.querySelector("[data-status-glyph]")).toBeNull();
  },
};
