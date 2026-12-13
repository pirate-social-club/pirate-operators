import { Show } from "solid-js";
import { StudyRouteLoadingState, StudyRouteLoadFailureState } from "../study/presentation/studying-route-states.tsx";
import { KaraokeRouteLoadingState, KaraokeRouteLoadFailureState } from "../karaoke/route-states.tsx";

export function PracticeOpening(props: { karaoke: boolean; failed: boolean; onExit(): void }) {
  const Loading = props.karaoke ? KaraokeRouteLoadingState : StudyRouteLoadingState;
  const Failure = props.karaoke ? KaraokeRouteLoadFailureState : StudyRouteLoadFailureState;
  return (
    <Show when={props.failed} fallback={
      <Loading label={props.karaoke ? "Loading karaoke" : "Loading Study"} onExit={props.onExit} />
    }>
      <Failure
        title={props.karaoke ? "Couldn’t open karaoke" : "Couldn’t open Study"}
        description="We couldn’t load the song or check your sign-in. Try opening this link again."
        onRetry={() => location.reload()}
        onGoHome={props.onExit}
      />
    </Show>
  );
}
