import { Button, IconCaretRight } from "../../design-system.ts";

// Shared by the member's own profile and the community About slot.
// Rendering this control must not read the board or load the page.
export function LeaderboardLink(props: { onOpen: () => void }) {
  return (
    <Button variant="ghost" class="h-12 w-full justify-between px-0" onClick={() => props.onOpen()}>
      Leaderboard
      <IconCaretRight class="size-4 rtl:rotate-180" />
    </Button>
  );
}
