// Actual Dance review page, controller and journey machine over the named
// simulated source ports. No device, provider or network is used.
//
// Ways the page can strand a dancer after "Submit for review", written down
// before the fixes they guard:
// 1. The submit succeeds, the page says "Submitted", and it never asks for the
//    verdict again until the dancer hides and shows the tab.
// 2. The dancer taps Submit (or toggles "Post if it passes") and locks the
//    phone. Hiding the tab cancels the request in flight, and the page comes
//    back asking them to resume a write the service had already accepted.
// 3. A read fails while a recording that was never submitted is showing. The
//    page says it could not confirm the send, offers "Continue" and takes
//    "Submit for review" away.
// 4. One read fails while the page waits for a verdict. The page stops asking
//    and the verdict never appears unless the dancer presses a button.
// 5. The first read fails for a dancer who submitted nothing, and the page
//    offers "Continue" and says the same sentence twice.
// 6. The opposite mistake: a submission whose answer never arrived must still
//    offer "Continue", at once and after a failed first read, and continuing
//    must send the original request once.
// 7. The page is unmounted while the recorder panel that owns the journey
//    lives on, and the page tells that shared journey access was lost, which
//    wipes the review and drops the dancer into "interrupted".
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDanceJourneyActor } from "../src/dance/source/dance-recorder-machine.ts";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import { privateV2SettledReview } from "./dance-private-v2-fixtures.ts";
import {
  captureFixture,
  mediaFixture,
  reviewFixture,
  sha,
  simulatedCanonicalReview,
  simulatedSource,
} from "./dance-source-fixtures.ts";

/** The words for a send, or a later change, that got no answer. */
const UNANSWERED = /needs confirmation|Couldn’t confirm it was sent/;

const disposers: (() => void)[] = [];
beforeEach(() => {
  // A phone-sized window: the page only offers submission below 768 px.
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  vi.useRealTimers();
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "visibilityState");
  document.body.replaceChildren();
});
function setVisibility(state: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

const offline = async (): Promise<never> => {
  throw new TypeError("Failed to fetch");
};
type Fixture = ReturnType<typeof simulatedSource>;

async function uploadedRecording() {
  const fixture = simulatedSource();
  Object.assign(fixture.c, captureFixture(Date.now()));
  fixture.setStatus(mediaFixture(fixture.c));
  fixture.setReview(reviewFixture(fixture.c));
  await fixture.seed({
    upload: {
      requestId: "SIMULATED_original_media",
      recordingSha256: sha(16),
      bytes: 4,
      mediaId: "media",
      put: "acknowledged",
      status: null,
    },
  });
  return fixture;
}
function mount(
  fixture: Fixture,
  journey?: ReturnType<typeof createDanceJourneyActor>,
  reviewId?: string,
) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <DanceReviewPage
        source={{ ...fixture.ports, nowMs: Date.now }}
        journey={journey}
        reviewId={reviewId}
        songLabel="Fixture song"
        onBack={() => {}}
        onAccessLost={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  const unmount = () => {
    disposers.splice(disposers.indexOf(dispose), 1);
    dispose();
    host.remove();
  };
  return { fixture, host, button, unmount };
}
async function mountUploadedRecording() {
  return mount(await uploadedRecording());
}
const occurrences = (text: string | null, part: string) =>
  (text ?? "").split(part).length - 1;

test(
  "a submitted recording shows its verdict without the dancer leaving the tab",
  async () => {
    const { fixture, host, button } = await mountUploadedRecording();
    await vi.waitFor(() =>
      expect(button("Submit for review")?.disabled).toBe(false),
    );
    button("Submit for review")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Submitted"));
    expect(fixture.calls).toContain("submit");

    // The reviewer decides while the dancer keeps the page open and visible.
    fixture.setReview(simulatedCanonicalReview(fixture.c, "pass"));
    await vi.waitFor(() => expect(host.textContent).toContain("Passed"), {
      timeout: 6000,
      interval: 100,
    });
    expect(host.textContent).not.toMatch(UNANSWERED);
  },
  15000,
);

test(
  "hiding the tab during a submission lets the accepted submission finish",
  async () => {
    const { fixture, host, button } = await mountUploadedRecording();
    let entered = false,
      release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const submit = fixture.client.submit;
    fixture.client.submit = async (...args: Parameters<typeof submit>) => {
      entered = true;
      await held;
      return submit(...args);
    };
    await vi.waitFor(() =>
      expect(button("Submit for review")?.disabled).toBe(false),
    );
    button("Submit for review")!.click();
    await vi.waitFor(() => expect(entered).toBe(true));

    // The dancer locks the phone while the request is in flight; the service
    // accepts it while the page is hidden, and then the dancer comes back.
    setVisibility("hidden");
    release();
    await vi.waitFor(() => expect(fixture.calls).toContain("submit"));
    setVisibility("visible");

    await vi.waitFor(() =>
      expect(button("Cancel review")?.disabled).toBe(false),
    );
    expect(host.textContent).toContain("Submitted");
    expect(host.textContent).not.toMatch(UNANSWERED);
    expect(button("Resume submission") ?? button("Continue")).toBeUndefined();
    expect(fixture.calls.filter((call) => call === "submit")).toHaveLength(1);
  },
  15000,
);

test(
  "hiding the tab during a visibility toggle lets the choice update finish",
  async () => {
    const v2 = privateV2SettledReview({
      verdict: "pass",
      showPubliclyIfPassed: true,
      releaseState: "private_kept",
    });
    const fixture = simulatedSource();
    let showPubliclyIfPassed = true;
    let revision = 1;
    const pendingReview = () => ({
      ...v2.review,
      revision,
      state: "awaiting_review" as const,
      decision: null,
      canonical: null,
      receipt: {
        ...v2.review.receipt,
        showPubliclyIfPassed,
      },
      publicationChoice: {
        showPubliclyIfPassed,
        revision,
        closed: false,
        releaseState: "pending" as const,
        releasedMediaId: null,
        reason: null,
      },
    });
    let entered = false,
      aborted = false,
      updates = 0,
      release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scope = {
      ...v2.scope,
      sessionKey: fixture.ports.scope.sessionKey,
      profileLabel: fixture.ports.scope.profileLabel,
    };
    const ports = {
      ...fixture.ports,
      scope,
      currentScope: () => scope,
      client: {
        ...fixture.ports.client,
        observe: async () => pendingReview(),
        updateVisibility: async (
          reviewId: string,
          _expectedRevision: number,
          nextVisibility: boolean,
          signal: AbortSignal,
        ) => {
          entered = true;
          updates++;
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          await held;
          if (signal.aborted) throw new DOMException("Aborted", "AbortError");
          showPubliclyIfPassed = nextVisibility;
          revision += 1;
          return {
            version: "pirate.dance/1" as const,
            commandId: "cmd-visibility-1",
            reviewId,
            revision,
            state: "awaiting_review" as const,
            intentId: null,
          };
        },
      },
    };
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(
      render(
        () => (
          <DanceReviewPage
            source={{ ...ports, nowMs: Date.now }}
            reviewId={v2.review.reviewId}
            songLabel="Fixture song"
            onBack={() => {}}
            onAccessLost={() => {}}
          />
        ),
        host,
      ),
    );
    const toggle = () =>
      host.querySelector<HTMLButtonElement>("[data-dance-pending-video-switch]");
    await vi.waitFor(() =>
      expect(toggle()?.getAttribute("aria-checked")).toBe("true"),
    );

    toggle()!.click();
    await vi.waitFor(() => expect(entered).toBe(true));

    // Locking the phone must not abort the in-flight visibility write.
    setVisibility("hidden");
    expect(aborted).toBe(false);
    release();
    await vi.waitFor(() => expect(showPubliclyIfPassed).toBe(false));
    expect(aborted).toBe(false);
    setVisibility("visible");

    await vi.waitFor(() =>
      expect(toggle()?.getAttribute("aria-checked")).toBe("false"),
    );
    expect(updates).toBe(1);
    expect(host.textContent).not.toMatch(UNANSWERED);
  },
  15000,
);

test("a failed read of a recording that was never submitted is only a failed read", async () => {
  const { fixture, host, button } = await mountUploadedRecording();
  await vi.waitFor(() =>
    expect(button("Submit for review")?.disabled).toBe(false),
  );
  const status = fixture.ports.media.status;
  fixture.ports.media.status = offline;
  window.dispatchEvent(new Event("online"));

  await vi.waitFor(() =>
    expect(host.textContent).toContain("Couldn’t check your dance"),
  );
  expect(host.textContent).not.toMatch(UNANSWERED);
  expect(button("Resume submission") ?? button("Continue")).toBeUndefined();
  expect(button("Submit for review")?.disabled).toBe(false);

  fixture.ports.media.status = status;
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() =>
    expect(host.textContent).not.toContain("Couldn’t check your dance"),
  );
  expect(button("Submit for review")?.disabled).toBe(false);
});

test(
  "one failed read while waiting for a verdict does not stop the page asking",
  async () => {
    const { fixture, host, button } = await mountUploadedRecording();
    await vi.waitFor(() =>
      expect(button("Submit for review")?.disabled).toBe(false),
    );
    button("Submit for review")!.click();
    await vi.waitFor(() => expect(host.textContent).toContain("Submitted"));

    const observe = fixture.client.observe!;
    let failed = 0;
    fixture.client.observe = async () => {
      failed++;
      return offline();
    };
    await vi.waitFor(() => expect(failed).toBeGreaterThan(0), {
      timeout: 6000,
      interval: 100,
    });
    fixture.client.observe = observe;
    fixture.setReview(simulatedCanonicalReview(fixture.c, "pass"));

    await vi.waitFor(() => expect(host.textContent).toContain("Passed"), {
      timeout: 6000,
      interval: 100,
    });
    expect(host.textContent).not.toMatch(UNANSWERED);
    expect(button("Resume submission") ?? button("Continue")).toBeUndefined();
  },
  20000,
);

test("a failed first read with nothing submitted offers a check, not a resume", async () => {
  const fixture = await uploadedRecording();
  const status = fixture.ports.media.status;
  fixture.ports.media.status = offline;
  const { host, button } = mount(fixture);

  await vi.waitFor(() =>
    expect(host.textContent).toContain("Couldn’t check your dance"),
  );
  expect(button("Check again")).toBeDefined();
  expect(button("Resume submission") ?? button("Continue")).toBeUndefined();
  expect(occurrences(host.textContent, "Couldn’t check your dance")).toBe(1);

  fixture.ports.media.status = status;
  button("Check again")!.click();
  await vi.waitFor(() =>
    expect(button("Submit for review")?.disabled).toBe(false),
  );
});

test(
  "a submission whose answer never arrived can still be resumed after a failed first read",
  async () => {
    const fixture = await uploadedRecording();
    const first = mount(fixture);
    await vi.waitFor(() =>
      expect(first.button("Submit for review")?.disabled).toBe(false),
    );
    const submit = fixture.client.submit,
      observe = fixture.client.observe!;
    fixture.client.submit = offline;
    first.button("Submit for review")!.click();
    await vi.waitFor(() =>
      expect(first.button("Continue")).toBeDefined(),
    );
    expect(first.host.textContent).toContain("Couldn’t confirm it was sent");
    expect(first.button("Submit for review")).toBeUndefined();
    expect(first.host.querySelector("video")).toBeNull();
    first.unmount();

    // The dancer comes back later and the first read fails too.
    fixture.client.observe = offline;
    const second = mount(fixture);
    await vi.waitFor(() =>
      expect(second.host.textContent).toContain("Couldn’t confirm it was sent"),
    );
    expect(second.host.textContent).not.toContain("Nothing was lost.");
    expect(second.button("Continue")).toBeDefined();

    fixture.client.submit = submit;
    fixture.client.observe = observe;
    second.button("Continue")!.click();
    await vi.waitFor(() =>
      expect(second.host.textContent).toContain("Submitted"),
    );
    expect(second.host.textContent).not.toMatch(UNANSWERED);
    expect(fixture.calls.filter((call) => call === "submit")).toHaveLength(1);
  },
  15000,
);

test("unmounting the page does not tell a shared journey that access was lost", async () => {
  const fixture = await uploadedRecording();
  const journey = createDanceJourneyActor({ initialReview: true }).start();
  try {
    const { button, unmount } = mount(fixture, journey);
    await vi.waitFor(() =>
      expect(button("Submit for review")?.disabled).toBe(false),
    );
    expect(journey.getSnapshot().context.review).not.toBeNull();

    unmount();

    expect(journey.getSnapshot().matches("recovery")).toBe(false);
    expect(journey.getSnapshot().context.review).not.toBeNull();
  } finally {
    journey.stop();
  }
});

test("canonical safe pass with pending public release keeps observing until terminal without extra writes or review deadline", async () => {
  vi.useFakeTimers();
  const pending = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "pending",
  });
  const released = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "released",
    releasedMediaId: "22222222-2222-4222-8222-222222222222",
  });
  let currentReview = pending.review;
  let observeCalls = 0;
  let writeCalls = 0;
  const fixture = simulatedSource();
  const scope = {
    ...pending.scope,
    sessionKey: fixture.ports.scope.sessionKey,
    profileLabel: fixture.ports.scope.profileLabel,
  };
  const ports = {
    ...fixture.ports,
    scope,
    currentScope: () => scope,
    client: {
      ...fixture.ports.client,
      observe: async () => {
        observeCalls++;
        return currentReview;
      },
      submit: async () => {
        writeCalls++;
        throw Error("unexpected_write");
      },
      withdraw: async () => {
        writeCalls++;
        throw Error("unexpected_write");
      },
      updateVisibility: async () => {
        writeCalls++;
        throw Error("unexpected_write");
      },
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <DanceReviewPage
          source={{ ...ports, nowMs: Date.now }}
          reviewId={pending.review.reviewId}
          songLabel="Fixture song"
          rewards={[{ title: "Reward badge" }]}
          onBack={() => {}}
          onAccessLost={() => {}}
        />
      ),
      host,
    ),
  );

  await vi.waitFor(() => expect(observeCalls).toBe(1));
  expect(host.textContent).toContain("Passed");
  expect(host.textContent).toContain(
    "Your video is being posted.",
  );
  expect(host.textContent).not.toContain("Review deadline");
  expect(host.textContent).not.toContain("If your dance passes, you get");
  expect(writeCalls).toBe(0);

  // Still pending on next poll; then reaches terminal released state.
  await vi.advanceTimersByTimeAsync(2000);
  expect(observeCalls).toBe(2);
  currentReview = released.review;
  await vi.advanceTimersByTimeAsync(2000);
  expect(observeCalls).toBe(3);
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Your video is posted.",
    ),
  );

  // Terminal releaseState must stop polling.
  await vi.advanceTimersByTimeAsync(6000);
  expect(observeCalls).toBe(3);
  expect(writeCalls).toBe(0);
});

test("pending public release observation respects visibility, teardown and the 90 observation limit", async () => {
  vi.useFakeTimers();
  const pending = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "pending",
  });
  let observeCalls = 0;
  const fixture = simulatedSource();
  const scope = {
    ...pending.scope,
    sessionKey: fixture.ports.scope.sessionKey,
    profileLabel: fixture.ports.scope.profileLabel,
  };
  const ports = {
    ...fixture.ports,
    scope,
    currentScope: () => scope,
    client: {
      ...fixture.ports.client,
      observe: async () => {
        observeCalls++;
        return pending.review;
      },
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <DanceReviewPage
        source={{ ...ports, nowMs: Date.now }}
        reviewId={pending.review.reviewId}
        songLabel="Fixture song"
        onBack={() => {}}
        onAccessLost={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);

  await vi.waitFor(() => expect(observeCalls).toBe(1));

  // Hidden tab pauses observation; visible tab resumes and resets the counter.
  setVisibility("hidden");
  await vi.advanceTimersByTimeAsync(6000);
  expect(observeCalls).toBe(1);

  setVisibility("visible");
  await vi.waitFor(() => expect(observeCalls).toBe(2));

  // Hit the existing 90-observation limit (1 initial visible read + 90 scheduled polls).
  for (let i = 0; i < 95; i++) {
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(observeCalls).toBe(92);
  expect(host.textContent).toContain(
    "You can leave this screen. Check for updates when you return.",
  );

  // Teardown cancels any pending timers and prevents further reads.
  setVisibility("visible");
  await vi.waitFor(() => expect(observeCalls).toBe(93));
  dispose();
  disposers.pop();
  host.remove();
  await vi.advanceTimersByTimeAsync(6000);
  expect(observeCalls).toBe(93);
});
