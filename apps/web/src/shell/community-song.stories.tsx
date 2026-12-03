import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ShellCompositionPreview } from "../../test/shell-composition-inputs.tsx";

// The real song detail route inside the production shell, over the same
// offline inputs as the Home feed stories.
const meta = {
  title: "Community/Screens/Song detail",
  tags: ["screen"],
  component: ShellCompositionPreview,
  args: { scenario: "song-detail" },
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The song post route (`src/shell/community-pages.tsx`, the `song` view): the song card and its activity row.",
      },
    },
  },
} satisfies Meta<typeof ShellCompositionPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedIn: Story = {};
