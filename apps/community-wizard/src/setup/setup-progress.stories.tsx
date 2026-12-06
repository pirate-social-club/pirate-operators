import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { WaitPage } from "./setup-states.tsx";
import { domain } from "./setup-story-fixtures.ts";

// Reference only: waits with their step list, as Paper draws them. The
// installed Wizard shows these rows once the server reports step progress
// (proposal C12); until then it renders the flow stories' plain waits.
const meta = {
  title: "Wizard/Setup/Reference · server progress (C12)",
  tags: ["screen", "reference"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Installing: Story = {
  name: "installing-progress",
  render: () => <WaitPage current={2} domain={domain} elapsed="1:42" kind="installing" />,
};
export const Registering: Story = {
  name: "registering-progress",
  render: () => <WaitPage current={2} domain={domain} elapsed="3:10" kind="registering" />,
};
export const Activating: Story = {
  name: "activating-progress",
  render: () => <WaitPage current={1} domain={domain} elapsed="0:48" kind="activating" />,
};
