import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceOwnerReviewSurface } from "../src/dance/reference-owner-surface.tsx";
import { DanceSongPage } from "../src/dance/source/dance-song-page.tsx";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import { createDancePreparationController } from "../src/dance/source/dance-preparation-controller.ts";
import { createDanceRecordingController } from "../src/dance/source/dance-recording.ts";
import { VideoCaptureError } from "../src/dance/source/platform/capture-failure.ts";
import { simulatedTerminalJourney, terminalSignal } from "./dance-terminal-recovery-fixtures.ts";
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

// Mount the normal song page with the real client and command journal.
// HTTP, the account, storage, camera, guide and encoder are simulated.
async function openDance(
  scenario: "fresh" | "denied" | "saved" | "uncertain" = "fresh",
  openCamera?: () => Promise<MediaStream>,
) {
  const journey = simulatedTerminalJourney();
  const ports = journey.select(scope);
  const recordings = simulatedRecordingStorage();
  const capture = journey.cA;
  Object.assign(capture, captureFixture(Date.now()));
  journey.clock(capture.reservedAtMs + 1);
  if (scenario === "saved" || scenario === "uncertain") {
    const preparation = createDancePreparationController(ports);
    if (scenario === "uncertain") {
      journey.transport.captureMode = "lost_before_acceptance";
      await expect(preparation.start(consent.termsHash, terminalSignal())).rejects.toThrow(/response_unknown/);
      journey.transport.captureMode = "accepted";
    } else {
      const ready = await preparation.start(consent.termsHash, terminalSignal());
      if (ready.kind !== "capture_ready") throw Error("expected existing capture");
      await createDanceRecordingController({ ...ports, storage: recordings.storage }).retain(
        ready,
        {
          sessionId: capture.captureId,
          termsHash: capture.termsHash,
          durationMs: capture.durationSamples / 48,
          file: new File(["saved take"], "take.mp4", { type: "video/mp4" }),
        },
        terminalSignal(),
      );
    }
  }
  const prepared = vi.fn(ports.client.prepareCapture!);
  ports.client.prepareCapture = prepared;
  let cameraOpened = 0, takes = 0;
  let account = scope;
  // SAFETY: the stand-in has no tracks and never reads frames.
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
        if (scenario === "denied") throw new VideoCaptureError("camera_denied", "Denied");
        return openCamera ? openCamera() : fakeStream;
      },
      capture: () => {
        takes++;
        throw new VideoCaptureError("interrupted", "Simulated interruption");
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
          playback={ports.playback}
          account={{
            current: () => account,
            load: async () => scope,
            subscribe: () => () => {},
          }}
          catalogue={{
            options: async () => ({
              choices: [
                {
                  ...scope,
                  title: "Fixture song",
                  durationMs: capture.durationSamples / 48,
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
            ...ports,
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

  const camera = async () => {
    await vi.waitFor(() => {
      expect(host.querySelector('video[aria-label="Camera preview"]')).not.toBeNull();
      expect(host.querySelector('button[aria-label="Record"]')).not.toBeNull();
    }, { timeout: 5000 });
    expect(cameraOpened).toBe(1);
  };
  return {
    host, camera, prepared, recordings, capture,
    opened: () => cameraOpened,
    takes: () => takes,
    changeSession: () => { account = { ...scope, sessionKey: "replacement" }; },
    requests: () => journey.requests.filter(r => r.path.endsWith("/captures")).map(r => r.body),
  };
}

test("Do this dance opens the camera directly and a double Record tap accepts the displayed terms once", async () => {
  const page = await openDance();
  const { host, prepared } = page;
  await page.camera();
  expect(host.querySelector('[aria-label="Captured Dance terms"]')).toBeNull();
  expect(host.textContent).not.toContain("Before you record");
  expect(host.textContent).not.toContain("Accept and continue");
  expect.soft(host.querySelector("[data-dance-recorder]")?.textContent).toContain(consent.text);
  expect.soft(prepared).not.toHaveBeenCalled();
  expect.soft(page.requests()).toHaveLength(0);
  const record = host.querySelector<HTMLButtonElement>('button[aria-label="Record"]')!;
  record.click();
  record.click();
  await vi.waitFor(() => expect(page.takes()).toBe(1));
  expect(page.requests()).toHaveLength(1);
  const body = JSON.parse(page.requests()[0]!);
  expect(body).toMatchObject({
    songKey: scope.songKey, referenceId: scope.reference!.id, offerId: scope.offerId,
  });
  expect(page.capture.consent?.receiptId).toBe(body.commandId);
  expect(body.consent).toEqual(prepared.mock.calls[0]![4]);
  expect(prepared.mock.calls.map(call => call[4])).toEqual([
    {
      accepted: true,
      version: consent.version,
      termsHash: consent.termsHash,
      publicityPolicyHash: consent.publicityPolicyHash,
    },
  ]);
});

test("camera denial and retry never accept the terms", async () => {
  const page = await openDance("denied");
  await vi.waitFor(() => expect(page.host.textContent).toContain("Camera is off"));
  await press(page.host, "Try again");
  await vi.waitFor(() => expect(page.opened()).toBe(2));
  expect.soft(page.requests()).toHaveLength(0);
  expect(page.prepared).not.toHaveBeenCalled();
});

test("closing the camera without a take leaves no acceptance", async () => {
  const page = await openDance();
  await page.camera();
  await press(page.host, "Close video capture");
  await vi.waitFor(() => expect(page.host.querySelector("[data-dance-recorder]")).toBeNull());
  expect.soft(page.requests()).toHaveLength(0);
  expect(page.prepared).not.toHaveBeenCalled();
});

test("leaving during camera setup stops a late stream without acceptance", async () => {
  let opened!: (stream: MediaStream) => void;
  const pending = new Promise<MediaStream>(resolve => { opened = resolve; });
  const page = await openDance("fresh", () => pending);
  await vi.waitFor(() => expect(page.opened()).toBe(1));
  disposers.splice(0).forEach(dispose => dispose());
  const stop = vi.fn();
  // SAFETY: only the stop callback is exercised.
  opened({ getTracks: () => [{ stop }] } as unknown as MediaStream);
  await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  expect.soft(page.requests()).toHaveLength(0);
  expect(page.prepared).not.toHaveBeenCalled();
});

test("a stale Record tap after a session change authorizes nothing", async () => {
  const page = await openDance();
  await page.camera();
  page.changeSession();
  await press(page.host, "Record");
  await vi.waitFor(() => expect(page.host.querySelector('video[aria-label="Camera preview"]')).toBeNull());
  expect(page.takes()).toBe(0);
  expect.soft(page.requests()).toHaveLength(0);
  expect(page.prepared).not.toHaveBeenCalled();
});

test("a saved take reopens for upload with its original receipt and no new agreement", async () => {
  const page = await openDance("saved");
  await vi.waitFor(() => expect(page.host.textContent).toContain("Resume upload"));
  expect(page.opened()).toBe(0);
  expect(page.prepared).not.toHaveBeenCalled();
  expect(page.requests()).toHaveLength(1);
  const saved = page.recordings.records.get(page.capture.captureId)!;
  expect(JSON.parse(saved.metadataJson).consentReceiptId).toBe(JSON.parse(page.requests()[0]!).commandId);
});

test("an uncertain capture waits for explicit retry and replays the same bytes", async () => {
  const page = await openDance("uncertain");
  await vi.waitFor(() => expect(page.host.textContent).toContain("Connection lost"));
  const [original] = page.requests();
  expect(original).toBeTruthy();
  expect(page.requests()).toHaveLength(1);
  expect(page.opened()).toBe(0);
  await press(page.host, "Try again");
  await page.camera();
  expect(page.requests()).toEqual([original, original]);
  expect(page.prepared).not.toHaveBeenCalled();
});

// The right to post comes with the full answer, after the page has opened. Ways
// this can fail: New dance stays hidden, or stays shown once the right has gone;
// asking again reads the dances again; an open camera is closed or opened twice.
test("New dance follows the right to post without touching the list or an open camera", async () => {
  const f = simulatedSource();
  Object.assign(f.c, captureFixture(Date.now()));
  f.setStatus(mediaFixture(f.c));
  f.setReview(reviewFixture(f.c));
  const recordings = simulatedRecordingStorage();
  let cameraOpened = 0, cameraStopped = 0, lists = 0, asked = 0;
  const stream = {
    getTracks: () => [{ stop: () => { cameraStopped++; } }],
  } as unknown as MediaStream;
  const recorder: typeof createDanceRecorder = (options) =>
    createDanceRecorder({
      ...options,
      storage: recordings.storage,
      claimCapture: async () => ({ assertCurrent: () => {}, release: async () => {} }),
      openCamera: async () => { cameraOpened++; return stream; },
      prepareGuide: async ({ context }) => ({
        sessionId: context.session.session_id,
        termsHash: context.session.terms_hash,
        activate: async () => {},
        start: () => {},
        dispose: () => {},
      }),
    });
  const [mayPost, setMayPost] = createSignal(false);
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => (
    <DanceSongPage
      communityId={scope.communityId}
      songKey={scope.songKey}
      recorder={recorder}
      playback={f.ports.playback}
      account={{ current: () => scope, load: async () => scope, subscribe: () => () => {} }}
      catalogue={{
        options: async () => {
          lists++;
          return {
            choices: [{ ...scope, title: "Fixture song", durationMs: f.c.durationSamples / 48,
              playback: "ready", recordingAllowed: true }],
            consent, owner: false, cursor: null,
          };
        },
        latest: async () => null,
      }}
      source={(selected, terms, current) => ({
        ...f.ports, scope: selected, consent: terms, currentScope: current, nowMs: Date.now,
      })}
      canCreateDance={mayPost() ? async () => { asked++; return true; } : undefined}
      onCreateDance={mayPost() ? () => {} : undefined}
      onBack={() => {}}
      onSignIn={() => {}}
    />
  ), host));
  const newDance = () => host.querySelector("[data-dance-new]");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  await vi.waitFor(() => expect(host.querySelector('[aria-label^="Open Dance 1"]')).not.toBeNull());
  expect(newDance()).toBeNull();
  setMayPost(true);
  await vi.waitFor(() => expect(newDance()).not.toBeNull());
  setMayPost(false);
  await vi.waitFor(() => expect(newDance()).toBeNull());

  await press(host, "Open Dance 1 · 8.013 s");
  await press(host, "Do this dance");
  const camera = await vi.waitFor(() => {
    const node = host.querySelector('video[aria-label="Camera preview"]');
    expect(node).not.toBeNull();
    return node!;
  }, { timeout: 5000 });
  const before = asked;
  setMayPost(true);
  await vi.waitFor(() => expect(asked).toBeGreaterThan(before));
  await settle();
  expect(host.querySelector('video[aria-label="Camera preview"]')).toBe(camera);
  expect({ cameraOpened, cameraStopped, lists }).toEqual({ cameraOpened: 1, cameraStopped: 0, lists: 1 });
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
