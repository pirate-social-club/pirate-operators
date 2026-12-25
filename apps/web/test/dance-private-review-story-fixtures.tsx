/** Story-only harness for private v2 Dance takes. The capture and settled
 * reviews come from dance-private-v2-fixtures.ts (built on the actual V2
 * capture fixture); the ports are the simulated story ports with only the
 * journal, media status and review read pointed at that capture. Display
 * only: no provider, chain, upload or submission. Production never imports
 * this module. */
import type { JSX } from "@solidjs/web";
import { DanceResultPage } from "../src/dance/source/dance-result-page.tsx";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { emptyJourney } from "../src/dance/source/journey-store.ts";
import type { DanceJourneyEntry } from "../src/dance/source/journey-store.ts";
import {
  captureTarget,
  type DanceScope,
  type DanceSourcePorts,
} from "../src/dance/source/ports.ts";
import { mediaFixture, sha, simulatedSource } from "./dance-source-fixtures.ts";
import { privateV2SettledReview } from "./dance-private-v2-fixtures.ts";

const fixtureUrl = new URL(
  "./dance-fixtures/paper-neutral-avc-aac.mp4",
  import.meta.url,
).href;

export type PrivateDanceOutcome =
  | "passed_posted"
  | "passed_private"
  | "not_passed"
  | "not_reviewed";

const outcomes = {
  passed_posted: {
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "released",
    releasedMediaId: "22222222-2222-4222-8222-222222222222",
  },
  passed_private: {
    verdict: "pass",
    showPubliclyIfPassed: false,
    releaseState: "private_kept",
  },
  not_passed: {
    verdict: "not_passed",
    showPubliclyIfPassed: true,
    releaseState: "not_applicable",
  },
  // Nobody decided it before its deadline; the decision is removed below.
  not_reviewed: {
    verdict: "not_passed",
    showPubliclyIfPassed: true,
    releaseState: "not_applicable",
  },
} as const;

function privatePorts(
  settled: ReturnType<typeof privateV2SettledReview>,
  entry: (scope: DanceScope) => DanceJourneyEntry,
): DanceSourcePorts {
  const f = simulatedSource();
  const capture = settled.capture;
  const scope: DanceScope = {
    ...captureTarget(capture),
    sessionKey: "session_1",
    profileLabel: "Community profile",
  };
  const status = mediaFixture(capture as never, sha(16));
  return {
    ...f.ports,
    scope,
    currentScope: () => scope,
    nowMs: () => capture.reservedAtMs + 60_000,
    client: {
      ...f.ports.client,
      observe: async () => structuredClone(settled.review) as never,
    },
    journal: {
      read: async () => entry(scope),
      exclusive: async () => {
        throw Error("private_story_journal_is_read_only");
      },
    },
    media: {
      ...f.ports.media,
      status: async () => status,
      playback: async () => ({ url: fixtureUrl, expiresAtMs: capture.expiresAtMs }),
    },
  };
}

/** Review of an uploaded private v2 take, before submission: the dancer's
 * "Post if it passes" choice is offered (phone widths only). */
export function PrivateDanceReviewStory() {
  // Any settled review supplies the same real private v2 capture.
  const settled = privateV2SettledReview(outcomes.passed_private);
  const capture = settled.capture;
  const source = privatePorts(settled, (scope) => ({
    ...emptyJourney(scope),
    capture: capture as never,
    upload: {
      requestId: "story-upload",
      recordingSha256: sha(16),
      bytes: 1000,
      mediaId: "media",
      put: "acknowledged",
      status: null,
    },
    commands: {
      capture: { commandId: capture.consent.receiptId } as never,
    },
  }));
  return (
    <DanceReviewPage
      source={source}
      songLabel="Fixture song"
      localPreview={fixtureUrl}
      onBack={() => {}}
      onAccessLost={() => {}}
      onSignIn={() => {}}
    />
  );
}

/** The dancer's result for a settled private v2 take. */
export function PrivateDanceResultStory(props: {
  outcome: PrivateDanceOutcome;
  onBack?: () => void;
  participation?: JSX.Element;
}) {
  const settled = privateV2SettledReview(outcomes[props.outcome]);
  if (props.outcome === "not_reviewed")
    Object.assign(settled.review, {
      state: "expired",
      decision: null,
      canonical: null,
    });
  const source = privatePorts(settled, (scope) => emptyJourney(scope));
  return (
    <DanceResultPage
      source={source}
      songLabel="Fixture song"
      reviewId={settled.review.reviewId}
      onBack={props.onBack ?? (() => {})}
      onManage={() => {}}
      onTryAgain={() => {}}
      onSignIn={() => {}}
      onAccessLost={() => {}}
      participation={props.participation}
    />
  );
}
