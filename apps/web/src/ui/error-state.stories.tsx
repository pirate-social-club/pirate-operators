import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { ErrorState } from "./error-state.tsx";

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
