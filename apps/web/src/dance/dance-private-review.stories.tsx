// Private v2 Dance takes: the dancer's "Show publicly if it passes" choice on
// Review, and the three settled results. Every song allows members' videos, so
// the choice is always offered on phone. Captures and reviews are the real
// private v2 shapes from test/dance-private-v2-fixtures.ts; ports are
// simulated and display-only.
import {
  PrivateDanceResultStory,
  PrivateDanceReviewStory,
  type PrivateDanceOutcome,
} from "../../test/dance-private-review-story-fixtures.tsx";

export default {
  title: "Dance/Flows/Private review",
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    viewport: {
      options: {
        dancePhone: {
          name: "Dance phone",
          styles: { width: "390px", height: "844px" },
        },
      },
    },
    docs: {
      description: {
        component:
          "Actual DanceReviewPage and DanceResultPage on private v2 takes. Review offers \"Show publicly if it passes\"; results are passed and posted, passed and kept private, and not passed. Simulated ports; no provider, chain or upload acceptance.",
      },
    },
  },
  globals: { viewport: { value: "dancePhone" } },
};

async function waitFor<T>(find: () => T | null | undefined, what: string) {
  for (let n = 0; n < 300; n++) {
    const found = find();
    if (found) return found;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  }
  throw new globalThis.Error("Expected " + what);
}

export const ReviewWithSharingChoice = {
  render: () => <PrivateDanceReviewStory />,
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    const toggle = await waitFor(
      () =>
        root.querySelector<HTMLButtonElement>(
          'button[role="switch"][aria-label="Show publicly if it passes"]',
        ),
      "the Show publicly if it passes switch",
    );
    if (toggle.getAttribute("aria-checked") !== "true")
      throw new globalThis.Error("Sharing should default to on");
    await waitFor(
      () =>
        [...root.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === "Submit for review",
        ),
      "Submit for review",
    );
  },
};

function result(outcome: PrivateDanceOutcome, title: string, detail: string) {
  return {
    render: () => <PrivateDanceResultStory outcome={outcome} />,
    play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
      await waitFor(
        () => root.textContent?.includes(detail) || null,
        `"${detail}"`,
      );
      if (!root.textContent?.includes(title))
        throw new globalThis.Error(`Expected title "${title}"`);
      if (root.textContent?.includes("not currently permitted"))
        throw new globalThis.Error("No result may say posting is not permitted");
    },
  };
}

export const PassedPosted = result(
  "passed_posted",
  "Passed",
  "Your dance passed review. Your video was posted to the community feed.",
);
export const PassedPrivate = result(
  "passed_private",
  "Passed",
  "Your dance passed review. Your video stays private.",
);
export const NotPassed = result(
  "not_passed",
  "Not passed",
  "Your dance did not pass review. Your video was not posted publicly.",
);
