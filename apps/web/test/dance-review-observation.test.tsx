// Actual Dance review page, controller and journey machine over the named
// simulated source ports. No device, provider or network is used.
//
// Ways the page can strand a dancer after "Submit for review", written down
// before the fixes they guard:
// 1. The submit succeeds, the page says "Submitted", and it never asks for the
//    verdict again until the dancer hides and shows the tab.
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
  document.body.replaceChildren();
});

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
