import type { CommunityComposerScope } from "./community-composer-scope.ts";
import { PendingSongs } from "./reference/src/features/posts/song-submission/pending-songs.tsx";

/** Original card composition; no fake pending counter or public feed receipt.
 * Each action remains owned by the application scope, never by this view. */
export function CommunityPendingSongs(props: {
  scope: CommunityComposerScope;
  onOpenStatus(submissionId: string): void;
}) {
  return (
    <PendingSongs
      items={props.scope.items()}
      onCheck={props.scope.check}
      onRetry={props.scope.retry}
      onDismiss={props.scope.dismiss}
      onOpenStatus={(id) => {
        if (props.scope.openStatus(id)) props.onOpenStatus(id);
      }}
    />
  );
}
