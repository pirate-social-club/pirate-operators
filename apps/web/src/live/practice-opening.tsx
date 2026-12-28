import { Show } from "solid-js";
import { StudyRouteLoadingState, StudyRouteLoadFailureState } from "../study/presentation/studying-route-states.tsx";
export { StudyAuthRequiredState } from "../study/presentation/studying-route-states.tsx";
import { KaraokeRouteLoadingState, KaraokeRouteLoadFailureState } from "../karaoke/route-states.tsx";

export function PracticeOpening(props: { karaoke: boolean; failed: boolean; offline?: boolean; onExit(): void }) {
  const Loading = props.karaoke ? KaraokeRouteLoadingState : StudyRouteLoadingState;
  const Failure = props.karaoke ? KaraokeRouteLoadFailureState : StudyRouteLoadFailureState;
  return (
    <Show when={props.failed} fallback={
      <Loading label={props.karaoke ? "Loading karaoke" : "Loading Study"} onExit={props.onExit} />
    }>
      <Failure
        title={props.offline ? "Can’t connect" : "Couldn’t load this song"}
        description={props.offline ? "Check your connection." : ""}
        onRetry={() => location.reload()}
        onGoHome={props.onExit}
      />
    </Show>
  );
}
