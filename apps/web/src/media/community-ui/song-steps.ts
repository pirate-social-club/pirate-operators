import { createEffect, createSignal, type Accessor } from "solid-js";

import type { ComposerSteps } from "../reference/src/features/posts/post-composer/composer-steps.ts";
import type { ComposerTab } from "../reference/src/features/posts/post-composer/types.ts";
import type { ComposerStepName } from "../reference/src/features/posts/post-composer/utils.ts";

// The launch song composer is Song, then Review. There is no release-policy or
// videos step, so this track replaces the reference composer's
// song/rights/review track for the community composer only.
const songTrack: readonly ComposerStepName[] = ["song", "review"];

/**
 * Step state for the community song composer. A seed of 1 opens Song; any
 * later seed opens Review (a host seeds Review once the upload is prepared).
 * Seeding keeps applying until the user navigates, then never overrides their
 * choice again.
 */
export function createCommunitySongSteps(
  activeTab: Accessor<ComposerTab>,
  seed: Accessor<1 | 2 | 3 | undefined>,
): ComposerSteps {
  const track = (): readonly ComposerStepName[] =>
    activeTab() === "song" ? songTrack : [];
  const seedStep = (): ComposerStepName =>
    (seed() ?? 1) > 1 ? "review" : "song";
  let userNavigated = false;
  const [current, setCurrent] = createSignal<ComposerStepName>("song", {
    ownedWrite: true,
  });
  createEffect(
    () => [track(), seedStep()] as const,
    ([trackList, seededStep]) => {
      if (trackList.length === 0) {
        userNavigated = false;
        setCurrent(seededStep);
        return;
      }
      if (!userNavigated) setCurrent(seededStep);
    },
  );
  return {
    list: track,
    current,
    isFirst: () => current() === track()[0],
    isLast: () => current() === track()[track().length - 1],
    set: (step) => {
      if (!track().includes(step)) return;
      userNavigated = true;
      setCurrent(step);
    },
  };
}

/** The step after or before `step` on `steps`' track, or `step` itself. */
export function adjacentSongStep(
  steps: ComposerSteps,
  step: ComposerStepName,
  offset: 1 | -1,
): ComposerStepName {
  const list = steps.list();
  const index = list.indexOf(step);
  return index >= 0 ? (list[index + offset] ?? step) : step;
}
