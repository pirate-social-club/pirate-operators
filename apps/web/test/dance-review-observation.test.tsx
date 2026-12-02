// Actual Dance review page, controller and journey machine over the named
// simulated source ports. No device, provider or network is used.
//
// Ways the page can strand a dancer after "Submit for review", written down
// before the fixes they guard:
// 1. The submit succeeds, the page says "Submitted", and it never asks for the
//    verdict again until the dancer hides and shows the tab.
// 2. The dancer taps Submit and locks the phone. Hiding the tab cancels the
//    request in flight, and the page comes back asking them to resume a
//    submission the service had already accepted.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceReviewPage } from "../src/dance/source/dance-review-page.tsx";
import {
  captureFixture,
  mediaFixture,
  reviewFixture,
  sha,
  simulatedCanonicalReview,
  simulatedSource,
} from "./dance-source-fixtures.ts";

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

async function mountUploadedRecording() {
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
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <DanceReviewPage
          source={{ ...fixture.ports, nowMs: Date.now }}
          songLabel="Fixture song"
          onBack={() => {}}
          onAccessLost={() => {}}
        />
      ),
      host,
    ),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
  return { fixture, host, button };
}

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
    expect(host.textContent).not.toContain("needs confirmation");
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
    expect(host.textContent).not.toContain("needs confirmation");
    expect(button("Resume submission")).toBeUndefined();
    expect(fixture.calls.filter((call) => call === "submit")).toHaveLength(1);
  },
  15000,
);
