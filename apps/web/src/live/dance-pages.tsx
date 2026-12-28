import { createMemo, onCleanup, Show, untrack } from "solid-js";
import type { AnyDanceReview } from "../dance/capture.ts";
import { DanceProductionMount, type DancePublicFacts, type DanceSongNames } from "../dance/production.tsx";
import type { DanceSessionProducer } from "../dance/source/production-account.ts";
import type { DanceRoute } from "../shell/routing.ts";
import { DancePage, DancePageLoading, danceLoadingKind } from "../dance/dance-page.tsx";
import { DanceCommunityName, DancePublicationAvailable } from "../dance/publication-context.ts";
import { ErrorState } from "../ui/error-state.tsx";
import { sameValues } from "./same-values.ts";
import type { CommunityDanceCapability } from "./api.ts";

/** The default App reaches this real composition. There is no producer override.
 * A missing selected server policy never constructs private feature services. */
export function DancePageMount(props: {
  communityId: string;
  route: DanceRoute;
  session: DanceSessionProducer;
  capability: CommunityDanceCapability | null;
  loading: boolean;
  resolveSongPostId?(songKey: string): string | null;
  songNames?: DanceSongNames;
  facts?: DancePublicFacts;
  /** False until the full answer lets members post: a refusal before that is
   * asked about again. */
  postingConfirmed?: boolean;
  onCreateDance?(postId: string): void;
  onOpenQueue?(): void;
  onBack(): void;
  onSignIn(): void;
  onReview(review: AnyDanceReview): void;
  onManage(reviewId: string): void;
  onTryAgain?(review: AnyDanceReview): void;
  onAccessLost(): void;
  communityName?: () => string | undefined;
  publicationAvailable?: () => boolean;
}) {
  const snapshot = createMemo(() => {
    const route = props.route, capability = props.capability;
    const session = props.session.current();
    if (route.kind !== "dance" || !capability || props.loading ||
      capability.communityId !== props.communityId ||
      (route.communityId !== undefined && route.communityId !== props.communityId))
      return null;
    // Unknown/mixed profiles do not construct a legacy producer. The normal
    // App supplies the selected closed capability; this seam preserves its
    // profile as part of the keyed production owner's lifetime.
    if (capability.version !== "pirate.dance-capability/1" &&
      (capability.version !== "pirate.dance-capability/2" || capability.captureProfile !== "private-v2"))
      return null;
    if (capability.version === "pirate.dance-capability/1" && "captureProfile" in capability) return null;
    return {
      route: route.route,
      profile: capability.version === "pirate.dance-capability/2" ? capability.captureProfile : undefined,
      communityId: props.communityId,
      maximumBytes: capability.media.maximumBytes,
      generation: session?.generation ?? null,
    };
    // A new size limit is for the next recording. It does not end this one.
  }, { equals: (before, after) => sameValues(before, after, "maximumBytes") });
  const page = () => (
    <Show when={props.route.kind !== "none"}>
    <div class="live-study-overlay overflow-y-auto" data-dance-normal-entry>
      <Show when={snapshot()} fallback={
        <Show
          when={props.loading}
          fallback={
            <DancePage title="Dance" backLabel="Back to song" onBack={props.onBack}>
              <ErrorState
                page="whole"
                error
                tone="calm"
                title={props.route.kind === "invalid" ? "This isn’t here." : "Not available here."}
              />
            </DancePage>
          }
        >
          <DancePageLoading kind={danceLoadingKind(props.route)} onBack={props.onBack} />
        </Show>
      } keyed>{owner => {
        let alive = true;
        onCleanup(() => { alive = false; });
        const owns = () => alive && snapshot() === owner &&
          (props.session.current()?.generation ?? null) === owner.generation;
        // The host key owns this lifetime. Read the real session untracked
        // inside the nested mount to avoid creating a transient second owner.
        const session: DanceSessionProducer = {
          current: () => untrack(props.session.current),
          subscribe: props.session.subscribe,
        };
        return <DanceProductionMount
          session={session}
          communityId={owner.communityId}
          route={owner.route}
          maximumBytes={owner.maximumBytes}
          profile={owner.profile}
          resolveSongPostId={props.resolveSongPostId}
          songNames={props.songNames}
          facts={props.facts}
          postingConfirmed={props.postingConfirmed}
          onCreateDance={props.onCreateDance ? postId => { if (owns()) props.onCreateDance!(postId); } : undefined}
          onOpenQueue={props.onOpenQueue ? () => { if (owns()) props.onOpenQueue!(); } : undefined}
          onBack={() => { if (owns()) props.onBack(); }}
          onSignIn={() => { if (owns()) props.onSignIn(); }}
          onReview={review => {
            if (owns() && review.capture.communityId === owner.communityId)
              props.onReview(review);
          }}
          onManage={id => { if (owns()) props.onManage(id); }}
          onTryAgain={props.onTryAgain ? review => {
            if (owns() && review.capture.communityId === owner.communityId)
              props.onTryAgain!(review);
          } : undefined}
          onAccessLost={() => {
            // Planned mask/disposal has current() === null. Its old callback
            // cannot sign out a successor. Real denial retains this generation.
            if (owns() && owner.generation !== null) props.onAccessLost();
          }}
        />;
      }}</Show>
    </div>
  </Show>
  );
  const withPublication = () =>
    props.publicationAvailable ? (
      <DancePublicationAvailable value={props.publicationAvailable}>
        {page()}
      </DancePublicationAvailable>
    ) : (
      page()
    );
  return props.communityName ? (
    <DanceCommunityName value={props.communityName}>
      {withPublication()}
    </DanceCommunityName>
  ) : (
    withPublication()
  );
}
