import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { CodePage } from "./setup-pages.tsx";

// Paper proposal only. The paired Web2 wizard opens on the community name.
const meta = {
  title: "Wizard/Screens/Setup code (proposed)",
  tags: ["screen"],
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Code: Story = { name: "code", render: () => <CodePage value="8492 3104" /> };
export const CodeWrong: Story = {
  name: "code-wrong",
  render: () => <CodePage error="wrong" value="8492 3104" />,
};
export const CodeLocked: Story = {
  name: "code-locked",
  render: () => <CodePage error="locked" value="8492 3104" />,
};
export const CodeExpired: Story = {
  name: "code-expired",
  render: () => <CodePage error="expired" value="8492 3104" />,
};
