import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { type ProgressFacts, waitProgress } from "./setup-progress.ts";
import { WaitPage } from "./setup-states.tsx";

// Waits with the steps the runner can substantiate (proposal C12), drawn by
// the same mapping the installed Wizard uses, from these recorded facts.
// Waits with no placing fact are the plain waits in the flow stories, and
// publishing activation is always a plain wait.
const meta = {
  title: "Wizard/Setup/Waits · server progress (C12)",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const registration = (state: string): ProgressFacts["operations"] => [{ kind: "registration", state }];
const show = (kind: "installing" | "registering", facts: ProgressFacts) => (
  <WaitPage kind={kind} progress={waitProgress(kind, facts)} />
);

export const InstallingStarting: Story = {
  name: "installing-starting",
  render: () => show("installing", { observation: { state: "starting" } }),
};
export const RegisteringRecording: Story = {
  name: "registering-recording",
  render: () => show("registering", { operations: registration("signed"), fundedRecipients: 2 }),
};
export const RegisteringConfirming: Story = {
  name: "registering-confirming",
  render: () => show("registering", { operations: registration("dispatched"), fundedRecipients: 2 }),
};
export const RegisteringFunding: Story = {
  name: "registering-funding",
  render: () =>
    show("registering", {
      operations: [...registration("consumed")!, { kind: "topup", state: "consumed" }, { kind: "topup", state: "dispatched" }],
      fundedRecipients: 2,
    }),
};
