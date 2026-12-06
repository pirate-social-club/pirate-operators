import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { ShellCompositionPreview } from "../../test/shell-composition-inputs.tsx";

// Reuses the origin/main Community/Screens/Song detail story structure and
// extends it with song-only Web2 long-title and unavailable states over the
// shared SongDetailScreen component.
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
          "The song post route (`src/shell/song-detail-screen.tsx` mounted by `src/shell/community-pages.tsx`): unwrapped song title, persistent player, capability-gated activities, and lyrics.",
      },
    },
  },
} satisfies Meta<typeof ShellCompositionPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SignedIn: Story = {};
export const AnonymousSongOnlyLongTitle: Story = {
  args: { scenario: "song-detail-web2-long-title" },
};
export const Unavailable: Story = {
  args: { scenario: "song-detail-unavailable" },
};
