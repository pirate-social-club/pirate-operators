import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceOwnerReviewSurface } from "../src/dance/reference-owner-surface.tsx";
import { DanceSongPage } from "../src/dance/source/dance-song-page.tsx";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import {
  captureFixture,
  consent,
  mediaFixture,
  reviewFixture,
  scope,
  simulatedRecordingStorage,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const disposers: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        onchange: null,
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function press(host: HTMLElement, label: string) {
  const button = await vi.waitFor(
    () => {
      const found = [...host.querySelectorAll("button")].find(
        (node) =>
          node.getAttribute("aria-label") === label ||
          node.textContent?.trim() === label,
      );
      expect(found, label).toBeDefined();
      return found!;
    },
    { timeout: 5000 },
  );
  button.click();
}

test("tapping Do this dance opens the camera directly without a terms step while still sending catalog consent fields", async () => {
  const f = simulatedSource();
  Object.assign(f.c, captureFixture(Date.now()));
  f.setStatus(mediaFixture(f.c));
  f.setReview(reviewFixture(f.c));
  const recordings = simulatedRecordingStorage();
  const capturedConsents: unknown[] = [];
  const originalPrepareCapture = f.client.prepareCapture!;
  f.client.prepareCapture = async (
    targetKey,
    songKey,
    offerId,
    referenceId,
    acceptedConsent,
  ) => {
    capturedConsents.push(acceptedConsent);
    return originalPrepareCapture(
      targetKey,
      songKey,
      offerId,
      referenceId,
      acceptedConsent,
    );
  };

  let cameraOpened = 0;
  const fakeStream = { getTracks: () => [] } as unknown as MediaStream;
  const recorder: typeof createDanceRecorder = (options) =>
    createDanceRecorder({
      ...options,
      storage: recordings.storage,
      claimCapture: async () => ({
        assertCurrent: () => {},
        release: async () => {},
      }),
      openCamera: async () => {
        cameraOpened++;
        return fakeStream;
      },
      prepareGuide: async ({ context }) => ({
        sessionId: context.session.session_id,
        termsHash: context.session.terms_hash,
        activate: async () => {},
        start: () => {},
        dispose: () => {},
      }),
    });

  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <DanceSongPage
          communityId={scope.communityId}
          songKey={scope.songKey}
          recorder={recorder}
          playback={f.ports.playback}
          account={{
            current: () => scope,
            load: async () => scope,
            subscribe: () => () => {},
          }}
          catalogue={{
            options: async () => ({
              choices: [
                {
                  ...scope,
                  title: "Fixture song",
                  durationMs: f.c.durationSamples / 48,
                  playback: "ready",
                  recordingAllowed: true,
                },
              ],
              consent,
              owner: false,
              cursor: null,
            }),
            latest: async () => null,
          }}
          source={(selected, terms, current) => ({
            ...f.ports,
            scope: selected,
            consent: terms,
            currentScope: current,
            nowMs: Date.now,
          })}
          onBack={() => {}}
          onSignIn={() => {}}
        />
      ),
      host,
    ),
  );

  await press(host, "Open Dance 1 · 8.013 s");
  await press(host, "Do this dance");

  await vi.waitFor(
    () => {
      expect(
        host.querySelector('video[aria-label="Camera preview"]'),
      ).not.toBeNull();
      expect(
        [...host.querySelectorAll("button")].some(
          (node) => node.getAttribute("aria-label") === "Record",
        ),
      ).toBe(true);
    },
    { timeout: 5000 },
  );

  expect(cameraOpened).toBe(1);
  expect(host.querySelector('[aria-label="Captured Dance terms"]')).toBeNull();
  expect(host.textContent).not.toContain("Before you record");
  expect(host.textContent).not.toContain("Accept and continue");
  expect(capturedConsents).toEqual([
    {
      accepted: true,
      version: consent.version,
      termsHash: consent.termsHash,
      publicityPolicyHash: consent.publicityPolicyHash,
    },
  ]);
});

test("owner Dance review keeps What to review and verdict buttons without any confirmation disclaimer", () => {
  const c = captureFixture(Date.now());
  const detail = reviewFixture(c);
  const verdicts: string[] = [];
  const host = document.createElement("div");
  document.body.append(host);

  disposers.push(
    render(
      () => (
        <DanceOwnerReviewSurface
          loading={false}
          page={null}
          detail={detail}
          privatePreview={null}
          referencePreview={null}
          canPreview={true}
          canDecide={true}
          status="Waiting for review."
          previewReady={false}
          reviewDisclosure="Operator confirmation disclaimer that must not render."
          onPreview={() => {}}
          onSelect={() => {}}
          onMore={() => {}}
          onLoad={() => {}}
          onDecide={(verdict) => verdicts.push(verdict)}
        />
      ),
      host,
    ),
  );

  expect(host.textContent).toContain("What to review");
  expect(host.textContent).toContain(detail.capture.rubricText);
  expect(host.textContent).toContain("Dance interval: 0–");
  expect(host.textContent).not.toContain("By choosing Pass");
  expect(host.textContent).not.toContain("you confirm");
  expect(host.textContent).not.toContain(
    "Operator confirmation disclaimer that must not render.",
  );

  const buttons = [...host.querySelectorAll("button")];
  const passButton = buttons.find((node) => node.textContent?.trim() === "Pass");
  const notPassedButton = buttons.find(
    (node) => node.textContent?.trim() === "Not passed",
  );
  expect(passButton).toBeDefined();
  expect(notPassedButton).toBeDefined();

  passButton!.click();
  notPassedButton!.click();
  expect(verdicts).toEqual(["pass", "not_passed"]);
});
