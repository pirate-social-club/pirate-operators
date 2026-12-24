// Actual Dance recorder panel, journey machine, recorder and preparation
// controller over the named simulated source ports. The camera, guide and
// capture lease are stand-ins: no getUserMedia, no frames, no device.
//
// Ways the panel can strand a dancer who leaves the tab and comes back, written
// down before the fixes they guard:
// 1. Before a take starts nothing has been recorded yet. Coming back while
//    preparing or on the camera screen, the panel says the recording was
//    interrupted and offers "Resume recording", which can never succeed.
// 2. Something fails before a reservation exists. "Resume recording" finds
//    nothing to recover and repeats "This recording needs confirmation."
// 3. On the review screen after recording, coming back shows "interrupted"
//    instead of the review, because the nested page's unmount tells the shared
//    journey that access was lost.
// 4. The dancer taps Submit on that review screen and locks the phone. The
//    panel unmounts the review, which cancels the request in flight.
// 5. From a review of #118: the network comes back while the phone is still
//    locked. The reconnect handler resumes the journey as if the dancer had
//    returned, and preparation reopens the camera behind a hidden tab.
// 6. The dancer closes the camera without a take and opens the dance again.
//    The panel says a recording was interrupted, though there never was one.
// 7. The last dance of this song has its verdict. The dancer taps Try again and
//    reads "interrupted" and "finished" before a camera is offered.
// 8. The connection drops while the dance is reserved. The panel says a
//    recording was interrupted, or trying again reserves a second dance.
// 9. Flip leaves the first camera running, strands the dancer when the other
//    camera does not open, or opens a camera after they have left.
// 10. The page is opened again after a reservation lost its answer, or a sent
//    dance is opened without a connection. The panel says a recording was
//    interrupted, though nothing was recorded or the take was already sent.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceClientError } from "../src/dance/client.ts";
import { DanceRecorderPanel } from "../src/dance/source/dance-recorder-panel.tsx";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import {
  captureFixture,
  mediaFixture,
  reviewFixture,
  sha,
  simulatedCanonicalReview,
  simulatedRecordingStorage,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const disposers: (() => void)[] = [];
beforeEach(() => {
  // A phone-sized window: recording is only offered below 768 px.
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  // jsdom has no media playback; the panel only needs the calls to exist.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
  vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue();
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

type Fixture = ReturnType<typeof simulatedSource>;
function freshSource() {
  const fixture = simulatedSource();
  Object.assign(fixture.c, captureFixture(Date.now()));
  fixture.setStatus(mediaFixture(fixture.c));
  fixture.setReview(reviewFixture(fixture.c));
  return fixture;
}
function mount(
  fixture: Fixture,
  options?: { readonly openCamera?: (facing?: "user" | "environment") => Promise<MediaStream> },
) {
  const recordings = simulatedRecordingStorage();
  const opened: string[] = [];
  const recorder: typeof createDanceRecorder = (recorderOptions) =>
    createDanceRecorder({
      ...recorderOptions,
      storage: recordings.storage,
      claimCapture: async () => ({
        assertCurrent: () => {},
        release: async () => {},
      }),
      openCamera: async (facing) => {
        opened.push("camera");
        if (options?.openCamera) return options.openCamera(facing);
        // SAFETY: a trackless stand-in; nothing reads frames in these tests.
        return { getTracks: () => [] } as unknown as MediaStream;
      },
      prepareGuide: async ({ context }) => ({
        sessionId: context.session.session_id,
        termsHash: context.session.terms_hash,
        activate: async () => {},
        start: () => {},
        dispose: () => {},
      }),
      capture: () => {
        throw Error("unexpected_native_capture");
      },
    });
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <DanceRecorderPanel
          source={{ ...fixture.ports, nowMs: Date.now }}
          songLabel="Fixture song"
          recorder={recorder}
          onBack={() => {}}
          onAccessLost={() => {}}
        />
      ),
      host,
    ),
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (candidate) =>
        candidate.textContent?.trim() === name ||
        candidate.getAttribute("aria-label") === name,
    );
  const state = () =>
    host.querySelector("[data-dance-recorder]")?.getAttribute(
      "data-dance-recorder",
    );
  // Time passes while the phone is locked: the panel renders its hidden state
  // before the dancer returns. A hide and show inside one tick unmounts
  // nothing and would hide every defect listed above.
  const leave = async () => {
    setVisibility("hidden");
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  const leaveAndReturn = async () => {
    await leave();
    setVisibility("visible");
  };
  return { host, button, state, recordings, opened, leave, leaveAndReturn };
}

test("leaving while preparing before a take and returning reaches the camera", async () => {
  const fixture = freshSource();
  let releaseFirstCamera!: () => void;
  const firstCamera = new Promise<void>((resolve) => {
    releaseFirstCamera = resolve;
  });
  let attempts = 0;
  const { host, button, state, opened, leave } = mount(fixture, {
    openCamera: async () => {
      attempts++;
      if (attempts === 1) await firstCamera;
      // SAFETY: a trackless stand-in; nothing reads frames in these tests.
      return { getTracks: () => [] } as unknown as MediaStream;
    },
  });
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  expect(state()).toBe("entering");

  await leave();
  releaseFirstCamera();
  await new Promise((resolve) => setTimeout(resolve, 30));
  setVisibility("visible");

  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(button("Record")).toBeDefined();
  expect(host.textContent).not.toContain("interrupted");
  expect(button("Resume recording")).toBeUndefined();
  expect(fixture.calls.filter((call) => call === "capture")).toHaveLength(1);
});

test("Resume recording with nothing saved returns to the camera, not to a loop", async () => {
  const fixture = freshSource();
  // The first use of local state fails, before any reservation exists.
  const exclusive = fixture.ports.journal.exclusive;
  let failures = 1;
  fixture.ports.journal.exclusive = (async (...args) => {
    if (failures-- > 0) throw Error("simulated_storage_unavailable");
    return exclusive(...args);
  }) as typeof exclusive;
  const { host, button, state } = mount(fixture);
  await vi.waitFor(() => expect(button("Resume recording")).toBeDefined());
  expect(state()).toBe("recovery");

  button("Resume recording")!.click();

  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(button("Record")).toBeDefined();
  expect(host.textContent).not.toContain("needs confirmation");
  expect(button("Resume recording")).toBeUndefined();
});

test("leaving on the camera screen and returning shows the camera again", async () => {
  const fixture = freshSource();
  const { host, button, state, opened, leaveAndReturn } = mount(fixture);
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(opened).toHaveLength(1);

  await leaveAndReturn();

  await vi.waitFor(() => expect(opened).toHaveLength(2));
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(host.textContent).not.toContain("interrupted");
  expect(button("Resume recording")).toBeUndefined();
  // One reservation, reused when returning to the camera before any take.
  expect(fixture.calls.filter((call) => call === "capture")).toHaveLength(1);
});

test("closing the camera without a take and opening the dance again shows the camera", async () => {
  const fixture = freshSource();
  const first = mount(fixture);
  await vi.waitFor(() => expect(first.state()).toBe("camera"));
  first.button("Close video capture")!.click();
  await vi.waitFor(() => expect(fixture.calls).toContain("reset"));
  disposers.splice(0).forEach((dispose) => dispose());

  const again = mount(fixture);
  await vi.waitFor(() => expect(again.state()).toBe("camera"));
  expect(again.host.textContent).not.toContain("interrupted");
  expect(again.button("Record again")).toBeUndefined();
});

test("dancing again after a verdict opens the camera at once", async () => {
  const fixture = freshSource();
  await fixture.seed({
    submission: "accepted",
    upload: { requestId: "SIMULATED_original_media", recordingSha256: sha(16), bytes: 4, mediaId: "media", put: "acknowledged", status: null },
  });
  fixture.setReview(simulatedCanonicalReview(fixture.c, "not_passed"));
  const seen: string[] = [];
  const { host, state } = mount(fixture);
  const watch = new MutationObserver(() => seen.push(host.textContent ?? ""));
  watch.observe(host, { childList: true, subtree: true, characterData: true });
  await vi.waitFor(() => expect(state()).toBe("camera"));
  watch.disconnect();
  expect(seen.join(" ")).not.toMatch(/interrupted|finished|in time/);
});

test("a connection lost while reserving says so, and trying again sends the same request", async () => {
  const fixture = freshSource();
  const dispatch = fixture.client.dispatchPrepared!;
  const sent: string[] = [];
  fixture.client.dispatchPrepared = async (entry, signal) => {
    sent.push(entry.commandId);
    if (sent.length === 1) throw new DanceClientError("dance_response_unknown", true);
    return dispatch(entry, signal);
  };
  const { host, button, state } = mount(fixture);
  await vi.waitFor(() => expect(host.textContent).toContain("Connection lost"));
  expect(host.textContent).not.toContain("interrupted");
  button("Try again")!.click();
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(new Set(sent).size).toBe(1);
});

test("a reservation without an answer still says connection lost after a reload", async () => {
  const fixture = freshSource();
  const dispatch = fixture.client.dispatchPrepared!;
  const sent: string[] = [];
  let connected = false;
  fixture.client.dispatchPrepared = async (entry, signal) => {
    sent.push(entry.commandId);
    if (!connected) throw new DanceClientError("dance_response_unknown", true);
    return dispatch(entry, signal);
  };
  const before = mount(fixture);
  await vi.waitFor(() => expect(before.host.textContent).toContain("Connection lost"));
  disposers.splice(0).forEach((dispose) => dispose());
  const { host, button, state } = mount(fixture);
  await vi.waitFor(() => expect(host.textContent).toContain("Connection lost"));
  expect(host.textContent).not.toContain("interrupted");
  connected = true;
  button("Try again")!.click();
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(new Set(sent).size).toBe(1);
});

test("opening a sent dance without a connection says connection lost", async () => {
  const fixture = freshSource();
  await fixture.seed({
    submission: "accepted",
    upload: { requestId: "SIMULATED_original_media", recordingSha256: sha(16), bytes: 4, mediaId: "media", put: "acknowledged", status: null },
  });
  fixture.client.observe = async () => {
    throw new DanceClientError("dance_read_unavailable");
  };
  const { host, button } = mount(fixture);
  await vi.waitFor(() => expect(host.textContent).toContain("Connection lost"));
  expect(host.textContent).not.toContain("interrupted");
  expect(button("Try again")).toBeDefined();
});

function cameras(refuse?: "environment") {
  const open: string[] = [], asked: string[] = [];
  return {
    open,
    asked,
    openCamera: async (facing: "user" | "environment" = "user") => {
      asked.push(facing);
      if (facing === refuse) throw Error("simulated_camera_busy");
      open.push(facing);
      // SAFETY: only stop() is used; nothing reads frames in these tests.
      return {
        getTracks: () => [{ stop: () => { if (open.includes(facing)) open.splice(open.indexOf(facing), 1); } }],
      } as unknown as MediaStream;
    },
  };
}

test("Flip changes the camera, runs one at a time and keeps the reservation", async () => {
  const fixture = freshSource(), phone = cameras();
  const { button, state } = mount(fixture, phone);
  await vi.waitFor(() => expect(state()).toBe("camera"));
  button("Flip")!.click();
  await vi.waitFor(() => expect(phone.open).toEqual(["environment"]));
  await vi.waitFor(() => expect(button("Record")?.disabled).toBe(false));
  button("Flip")!.click();
  await vi.waitFor(() => expect(phone.open).toEqual(["user"]));
  expect(fixture.calls.filter((call) => call === "capture")).toHaveLength(1);
});

test("a second camera that does not open gives the first one back", async () => {
  const phone = cameras("environment");
  const { host, button, state } = mount(freshSource(), phone);
  await vi.waitFor(() => expect(state()).toBe("camera"));
  button("Flip")!.click();
  await vi.waitFor(() => expect(phone.asked).toEqual(["user", "environment", "user"]));
  await vi.waitFor(() => expect(button("Record")?.disabled).toBe(false));
  expect(phone.open).toEqual(["user"]);
  expect(host.textContent).not.toContain("Couldn’t");
});

test("leaving while the camera flips leaves no camera running", async () => {
  const phone = cameras();
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const { button, state, leave } = mount(freshSource(), {
    openCamera: async (facing) => {
      if (facing === "environment") await held;
      return phone.openCamera(facing);
    },
  });
  await vi.waitFor(() => expect(state()).toBe("camera"));
  button("Flip")!.click();
  await leave();
  answer();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(phone.asked).toContain("environment");
  expect(phone.open).toEqual([]);
  setVisibility("visible");
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(phone.open).toHaveLength(1);
});

async function mountOnReview() {
  const fixture = freshSource();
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
  const mounted = mount(fixture);
  await vi.waitFor(() =>
    expect(mounted.button("Resume upload")).toBeDefined(),
  );
  mounted.button("Resume upload")!.click();
  await vi.waitFor(() =>
    expect(mounted.button("Submit for review")?.disabled).toBe(false),
  );
  expect(mounted.state()).toBe("review");
  return { fixture, ...mounted };
}

test("leaving on the review screen and returning shows the review again", async () => {
  const { host, button, state, leaveAndReturn } = await mountOnReview();

  await leaveAndReturn();

  await vi.waitFor(() => expect(state()).toBe("review"));
  await vi.waitFor(() =>
    expect(button("Submit for review")?.disabled).toBe(false),
  );
  expect(host.textContent).not.toContain("interrupted");
  expect(button("Resume recording")).toBeUndefined();
});

test("a submission sent from the panel's review survives locking the phone", async () => {
  const { fixture, host, button, state, leave } = await mountOnReview();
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
  button("Submit for review")!.click();
  await vi.waitFor(() => expect(entered).toBe(true));

  await leave();
  release();
  await vi.waitFor(() => expect(fixture.calls).toContain("submit"));
  setVisibility("visible");

  await vi.waitFor(() =>
    expect(button("Cancel")?.disabled).toBe(false),
  );
  expect(state()).toBe("review");
  expect(host.textContent).toContain("Submitted");
  expect(host.textContent).not.toContain("needs confirmation");
  expect(host.textContent).not.toContain("interrupted");
  expect(fixture.calls.filter((call) => call === "submit")).toHaveLength(1);
});

test("the network coming back while the tab is hidden does not reopen the camera", async () => {
  const fixture = freshSource();
  const { state, opened, leave } = mount(fixture);
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(opened).toHaveLength(1);
  await leave();
  const hidden = state();
  expect(hidden).not.toBe("camera");

  window.dispatchEvent(new Event("online"));
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(opened).toHaveLength(1);
  expect(state()).toBe(hidden);
  setVisibility("visible");
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  await vi.waitFor(() => expect(state()).toBe("camera"));
  expect(fixture.calls.filter((call) => call === "capture")).toHaveLength(1);
});
