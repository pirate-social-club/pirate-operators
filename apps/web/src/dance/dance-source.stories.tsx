// CSF inputs/assertions adapted from actual c7 Flows/Dance/Recording stories.
// All ports are named simulations; no physical/storage/chain/provider acceptance.
import {
  DanceStory,
  type DanceStoryMode,
} from "../../test/dance-story-fixtures.tsx";
export default {
  title: "Dance/Flows/Recording",
  // The tier lives in metadata so the sidebar can group feature-first.
  tags: ["flow"],
  parameters: {
    layout: "fullscreen",
    viewport: {
      options: {
        dancePhone: {
          name: "Dance phone",
          styles: { width: "390px", height: "844px" },
        },
        danceDesktop: {
          name: "Dance desktop",
          styles: { width: "1280px", height: "800px" },
        },
      },
    },
    docs: {
      description: {
        component:
          "Follow a recording from camera preview through submission on a phone. Desktop users can browse the dance. The examples use a simulated camera and local responses.",
      },
    },
  },
};
const render = (mode: DanceStoryMode) => () => <DanceStory mode={mode} />;
async function button(root: HTMLElement, label: string) {
  for (let n = 0; n < 300; n++) {
    const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) =>
        b.getAttribute("aria-label") === label ||
        b.textContent?.trim() === label,
    );
    if (found) return found;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
  }
  throw new globalThis.Error("Expected source button: " + label);
}
// These are active negative assertions, not a skipped desktop play. Phone
// cases retain every original capture/recovery/submission/privacy assertion.
async function assertDesktopNoPosting(root: HTMLElement) {
  if (!root.ownerDocument.defaultView!.matchMedia("(min-width: 768px)").matches) return false;
  for (let n = 0; n < 300; n++) {
    if (root.querySelector('[data-dance-selection="ready"]')) break;
    if (n === 299) throw new globalThis.Error("Desktop reference selection did not settle");
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }
  const forbidden = ["Do this dance", "Accept and continue", "Record", "Resume upload", "Submit for review"];
  if ([...root.querySelectorAll("button")].some(b => forbidden.includes(b.textContent?.trim() ?? "")) || root.querySelector('video[aria-label="Camera preview"]')) throw new globalThis.Error("Desktop exposed new Dance posting");
  for (let n = 0; !root.querySelector('[data-dance-selection="ready"] [data-dance-phone-handoff] img'); n++) {
    if (n === 299) throw new globalThis.Error("A computer must offer the code for a phone");
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }
  return true;
}
async function frame(root: HTMLElement) {
  (await button(root, "Open Dance 1 · 8.013 s")).click();
  if (await assertDesktopNoPosting(root)) return false;
  (await button(root, "Do this dance")).click();
  await button(root, "Record");
  if (
    root.querySelector('[aria-label="Captured Dance terms"]') ||
    root.textContent?.includes("Before you record") ||
    root.textContent?.includes("Accept and continue")
  )
    throw new globalThis.Error("Captured Dance terms prompt appeared before camera");
  if (root.textContent?.includes("opening cue"))
    throw new globalThis.Error("No-pose source must not invent a cue");
  return true;
}
export const ChooseAndFrame = {
  render: render("camera"),
  globals: { viewport: { value: "dancePhone" } },
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) =>
    frame(canvasElement),
};
export const Desktop = {
  render: render("desktop"),
  globals: { viewport: { value: "danceDesktop" } },
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    (await button(root, "Open Dance 1 · 8.013 s")).click();
    await assertDesktopNoPosting(root);
  },
};
// Legacy v1 capture: a v1 take carries no public-video choice, so Review must
// not offer "Post if it passes". Private v2 takes are covered by
// Dance/Flows/Private review (dance-private-review.stories.tsx).
export const RecordAndReview = {
  name: "Record and review (legacy v1 capture)",
  render: render("camera"),
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    if (!(await frame(root))) return;
    (await button(root, "Record")).click();
    const submit = await button(root, "Submit for review");
    if (
      submit.disabled ||
      !root.querySelector('video[aria-label="Your private recording"]')
    )
      throw new globalThis.Error(
        "Explicit source take preview/submission required",
      );
    const media = root.querySelector('video[aria-label="Your private recording"]');
    if (media?.hasAttribute("controls") || !root.querySelector('button[aria-label="Back to dance"]') || ![...root.querySelectorAll("button")].some(b => b.textContent?.trim() === "Play recording")) throw new globalThis.Error("Review must keep full-media playback and direct exit");
    for (const copy of ["Perform the whole selected dance, keeping your full body visible.", "This recording is private. Public posting is not enabled.", "Same rewards either way."]) if (root.textContent?.includes(copy)) throw new globalThis.Error("Rejected product copy returned");
    if (root.textContent?.includes("Post if it passes"))
      throw new globalThis.Error("A legacy v1 take must not offer the public choice");
  },
};
export const SavedOriginal = {
  render: render("saved"),
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    (await button(root, "Open Dance 1 · 8.013 s")).click();
    if (await assertDesktopNoPosting(root)) return;
    (await button(root, "Do this dance")).click();
    (await button(root, "Resume upload")).click();
    await button(root, "Submit for review");
    if (
      [...root.querySelectorAll("button")].some(
        (b) => b.textContent?.trim() === "Record",
      )
    )
      throw new globalThis.Error("Recovery cannot recapture");
  },
};
export const UnknownSubmission = {
  render: render("unknown"),
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    if (!(await frame(root))) return;
    (await button(root, "Record")).click();
    (await button(root, "Submit for review")).click();
    (await button(root, "Continue")).click();
    await button(root, "Done");
    if (root.textContent?.includes("Passed"))
      throw new globalThis.Error("An acknowledged submission is not a verdict");
  },
};
/** Goes as far as the failure, so the story ends on the drawn screen. */
const failed = (mode: DanceStoryMode, then: string[] = [], title?: string) => ({
  render: render(mode),
  globals: { viewport: { value: "dancePhone" } },
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    (await button(root, "Open Dance 1 · 8.013 s")).click();
    if (await assertDesktopNoPosting(root)) return;
    for (const label of ["Do this dance", ...then]) (await button(root, label)).click();
    for (let n = 0; n < 300; n++) {
      const alert = root.querySelector('[role="alert"]')?.textContent;
      if (alert && (!title || alert.includes(title))) return;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    throw new globalThis.Error("Expected the failure screen: " + root.textContent);
  },
});
export const PermissionRefused = failed("permission");
export const NoCamera = failed("no_camera");
export const CameraBusy = failed("camera_busy");
export const RecordingStopped = failed("take_stopped", ["Record"]);
export const PhoneTurned = failed("take_turned", ["Record"]);
export const LeftThePage = failed("take_left", ["Record"]);
export const UnusableRecording = failed("take_unusable", ["Record"]);
export const OutOfSpace = failed("storage_full", ["Record"]);
export const TooManyUnfinished = failed("take_refused", ["Record"]);
export const ConnectionLost = failed("offline", ["Record"], "Connection lost");
export const SubmissionUnconfirmed = {
  render: render("unknown"),
  globals: { viewport: { value: "dancePhone" } },
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    if (!(await frame(root))) return;
    (await button(root, "Record")).click();
    (await button(root, "Submit for review")).click();
    await button(root, "Continue");
    if (!root.textContent?.includes("Couldn’t confirm it was sent"))
      throw new globalThis.Error("Expected the unconfirmed send: " + root.textContent);
  },
};
export const CheckFailed = {
  render: render("check_failed"),
  globals: { viewport: { value: "dancePhone" } },
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    await button(root, "Check again");
    if (!root.textContent?.includes("Couldn’t check your dance"))
      throw new globalThis.Error("Expected the failed check: " + root.textContent);
    if ([...root.querySelectorAll("button")].some(b => b.textContent?.trim() === "Back to dance"))
      throw new globalThis.Error("The cross goes back; Check again is the only button");
  },
};
export const AlreadyWaiting = { render: render("pending") };
export const SubmittedReview = { render: render("submitted_review") };
export const PassedVerdict = {
  render: render("passed_verdict"),
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    (await button(root, "Open Dance 1 · 8.013 s")).click();
    for (let n = 0; n < 300; n++) {
      const pill = root.querySelector("[data-dance-verdict-pill]");
      if (pill && pill.textContent?.includes("Passed")) return;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    }
    throw new globalThis.Error("Expected Passed verdict bar on selected dance");
  },
};
export const OwnerCannotRecord = { render: render("owner") };
export const SlowProcessing = { render: render("slow") };
export const OfflineThenReconnect = { render: render("offline") };
export const DeniedAfterPrivateLoad = {
  render: render("denied_after_load"),
  play: async ({ canvasElement: root }: { canvasElement: HTMLElement }) => {
    if (!(await frame(root))) return;
    (await button(root, "Record")).click();
    await button(root, "Submit for review");
    window.dispatchEvent(new Event("online"));
    await button(root, "Sign in");
    if (root.querySelector("video"))
      throw new globalThis.Error(
        "Denial must clear private camera/media/result state",
      );
  },
};
export const Loading = { render: render("loading") };
export const Anonymous = { render: render("anonymous") };
export const Error = { render: render("error") };
export const AdmissionHeld = { render: render("held") };
