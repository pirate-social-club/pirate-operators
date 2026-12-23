import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ListSkeleton } from "./list-skeleton.tsx";

const meta = {
  title: "Components/Feedback/ListSkeleton",
  tags: ["part"],
  component: ListSkeleton,
  args: { label: "Loading songs" },
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "A loading list (Paper Patterns/States/PageStates): rows in the shape of the list, with a label only screen readers hear.",
      },
    },
  },
} satisfies Meta<typeof ListSkeleton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Rows: Story = {};
