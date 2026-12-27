import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { untrack } from "solid-js";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { localChat } from "../../test/live-chat-fixture.ts";
import { inArabic } from "../../test/story-language.ts";
import { Toaster } from "../design-system.ts";
import { transactionHref } from "./live-storage-payment.tsx";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "./live-broadcast.tsx";
import type { ActiveLiveHost, LiveBroadcastView, LivePublicationView, LiveSetupView } from "../../../../packages/community/live.ts";

const createdAt = Date.UTC(2026, 10, 28, 12, 0, 0);
const setup: LiveSetupView = {
  schema: "pirate.community-live/1",
  id: "11111111-1111-4111-8111-111111111111",
  communityId: "catalog-community",
  accountId: "host-account",
  title: "Saturday studio session",
  replayHours: 72,
  createdAtMs: createdAt,
  updatedAtMs: createdAt,
};
const broadcast: LiveBroadcastView = {
  schema: "pirate.community-live-broadcast/1",
  id: "22222222-2222-4222-8222-222222222222",
  setupId: setup.id,
  communityId: setup.communityId,
  accountId: setup.accountId,
  postId: `0x${"ab".repeat(32)}`,
  slug: "saturday-studio-session-abababab",
  postPath: "/posts/saturday-studio-session-abababab/",
  title: setup.title,
  state: "live",
  startedAtMs: createdAt,
  replayUntilMs: createdAt + 72 * 60 * 60 * 1000,
  playlistPath: "live.m3u8",
  mediaTransport: "swarm",
  createdAtMs: createdAt,
  updatedAtMs: createdAt,
};
/** A painted canvas stands in for the camera, so no device is opened. */
function fixtureStream() {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const context = canvas.getContext("2d");
  if (context) {
    context.fillStyle = "dimgray";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  return canvas.captureStream(1);
}
/** With a silent microphone, which can be turned off and on. */
function fixtureCamera() {
  const stream = fixtureStream();
  for (const track of new AudioContext().createMediaStreamDestination().stream.getAudioTracks()) stream.addTrack(track);
  return stream;
}
const publication = (saved: boolean): LivePublicationView => ({
  mode: "swarm", playback: "direct-gateway", pendingFiles: 0, activeUploads: 0, pendingPlaylistUpdates: 0,
  confirmedFiles: saved ? 12 : 0, confirmedPlaylistUpdates: saved ? 6 : 0, confirmedBytes: saved ? 9_000_000 : 0,
  failedFiles: 0, ...(saved ? { finalConfirmedAtMs: createdAt + 61_000 } : {}),
});
function ports(): LiveBroadcastPorts {
  return {
    // 12 minutes and 36 seconds into the live, as drawn.
    now: () => createdAt + 756_000,
    openPreview: async () => fixtureCamera(),
    createSetup: async ({ title }) => ({ ...setup, title }),
    goLive: async () => ({ setup, broadcast }),
    readBroadcast: async () => broadcast,
    endBroadcast: async () => ({ ...broadcast, state: "ended", endedAtMs: createdAt + 60_000, publication: publication(true) }),
    uploadFile: async () => undefined,
    startCapture: async () => ({
      error: new Promise<void>(() => undefined),
      uploadedPaths: () => [],
      bytesUploaded: () => 0,
      encoderStoppedAtMs: () => undefined,
      stop: async () => undefined,
      cancel: async () => undefined,
      replaceVideoTrack: async () => undefined,
    }),
  };
}

type Failure = "no-camera" | "camera-busy" | "switch" | "upload" | "reconnecting" | "encoder" | "no-replay" | "takeover" | "expired" | "ended" | "camera" | "start" | "resume" | "resume-encoder";
/** The page before was closed or reloaded, and the server still holds its live. */
const resumable: ActiveLiveHost = { id: broadcast.id, title: broadcast.title, revision: 1, interrupted: true };
function LiveBroadcastFixture(props: { failure?: Failure; paid?: boolean; chat?: boolean | "full" }) {
  const local = localChat({ as: "harbor.pirate", full: untrack(() => props.chat === "full") });
  return (
    <main class="min-h-dvh w-full bg-background text-foreground md:grid md:place-items-center md:p-8">
      <h1 class="sr-only">Broadcast studio</h1>
      <LiveBroadcastFlow onClose={() => undefined}
        chat={props.chat ? local.chat : undefined}
        initialSetup={props.failure && !props.failure.startsWith("resume") ? setup : undefined}
        paymentHref={props.paid ? transactionHref("0x" + "6".repeat(64)) : undefined}
        resumeHost={props.failure?.startsWith("resume") ? resumable : undefined}
        ports={{
          ...ports(),
          ...(props.failure === "camera" ? { openPreview: () => Promise.reject(new Error("NotAllowedError")) } : {}),
          ...(props.failure === "no-camera" || props.failure === "camera-busy" ? {
            openPreview: () => Promise.reject(new DOMException("no picture",
              props.failure === "no-camera" ? "NotFoundError" : "NotReadableError")),
          } : {}),
          ...(props.failure === "switch" ? { openPreview: async (options) => {
            if (options?.facingMode === "environment") throw new Error("NotReadableError");
            return fixtureStream();
          } } : {}),
          ...(props.failure?.startsWith("resume") ? { active: async () => resumable, resume: async () => broadcast } : {}),
          ...(props.failure === "start" ? { goLive: () => Promise.reject(new Error("unavailable")) } : {}),
          ...(props.failure === "no-replay" ? {
            endBroadcast: async () => ({ ...broadcast, state: "ended" as const, publication: publication(false) }),
          } : {}),
          ...(props.failure === "upload" ? {
            startCapture: async (input) => ({ ...await ports().startCapture(input), error: Promise.reject(new Error("offline")) }),
          } : {}),
          checkCapture: async () => {
            if (props.failure === "encoder" || props.failure === "resume-encoder") throw new Error("live_capture_capability_unavailable");
          },
          heartbeat: async () => {
            if (props.failure === "reconnecting") throw new Error("offline");
            if (props.failure === "takeover") throw new Error("live_capture_changed");
            if (props.failure === "expired") throw new Error("live_capture_expired");
            if (props.failure === "ended") throw new Error("live_broadcast_ended");
          },
        }} />
      <Toaster />
    </main>
  );
}

const openCamera = async (canvas: ReturnType<typeof within>) => {
  await userEvent.type(await canvas.findByLabelText("Live title"), "Saturday studio session");
  await userEvent.click(canvas.getByRole("button", { name: "Continue" }));
  await canvas.findByRole("heading", { name: "Saturday studio session" });
};
const goLive = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await openCamera(canvas);
  const start = canvas.getByRole("button", { name: "Go live" });
  await waitFor(() => expect(start).toBeEnabled());
  await userEvent.click(start);
  await canvas.findByText("You are live");
  return canvas;
};

/** End live asks first. */
const endLive = async (canvas: ReturnType<typeof within>) => {
  await userEvent.click(canvas.getByRole("button", { name: "End live" }));
  const dialog = within(await within(document.body).findByRole("dialog", { name: "End live?" }));
  // It takes the focus two frames after it opens. No person presses sooner.
  await waitFor(() => expect(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus());
  await userEvent.click(dialog.getByRole("button", { name: "End live" }));
};

const meta = {
  title: "Live/Flows/Broadcast",
  tags: ["flow"],
  component: LiveBroadcastFixture,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "The standard host flow goes from the title to the camera and the broadcast without checkout. Paid hosts check storage before opening the camera. See Live → Flows → Storage payment. These examples use a simulated camera and local data.",
      },
    },
    viewport: {
      options: {
        livePhone: { name: "Live phone", styles: { width: "390px", height: "844px" } },
        liveSideways: { name: "Live phone held sideways", styles: { width: "568px", height: "320px" } },
        liveLow: { name: "Live low window", styles: { width: "1280px", height: "480px" } },
        liveDesktop: { name: "Live desktop", styles: { width: "1280px", height: "900px" } },
      },
    },
  },
} satisfies Meta<typeof LiveBroadcastFixture>;
export default meta;
type Story = StoryObj<typeof meta>;

export const MobileTitle: Story = {
  name: "Mobile title",
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const title = await canvas.findByLabelText("Live title");
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeDisabled();
    await expect(canvasElement.querySelector("video")).toBeNull();
    await userEvent.type(title, "Saturday studio session");
    await expect(canvas.getByRole("button", { name: "Continue" })).toBeEnabled();
  },
};
export const DesktopTitle: Story = { ...MobileTitle, name: "Desktop title", globals: { viewport: { value: "liveDesktop" } } };
export const MobilePreview: Story = {
  name: "Mobile preview",
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openCamera(canvas);
    await waitFor(() => expect(canvas.getByRole("button", { name: "Go live" })).toBeEnabled());
    // This preview starts after any required storage reservation.
    await expect(canvas.queryByRole("region", { name: "Storage payment" })).toBeNull();
    await expect(canvas.queryByText(/payment|xBZZ|storage/i)).toBeNull();
  },
};
export const DesktopPreview: Story = {
  name: "Desktop preview",
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("heading", { level: 1, name: "Broadcast studio" })).toBeInTheDocument();
    await openCamera(canvas);
    await waitFor(() => expect(canvas.getByRole("button", { name: "Go live" })).toBeEnabled());
  },
  globals: { viewport: { value: "liveDesktop" } },
};
export const MobileLive: Story = {
  name: "Mobile live",
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    // Only the picture, the running time, End live, the camera switch and the microphone.
    await expect(canvas.getAllByRole("button").map(button => button.getAttribute("aria-label") ?? button.textContent))
      .toEqual(["End live", "Flip camera", "Turn microphone off"]);
    // End live is small and at the top, beside the running time.
    await expect(canvas.getByRole("button", { name: "End live" }).getBoundingClientRect().bottom).toBeLessThan(80);
    await expect(canvas.getByRole("timer")).toHaveTextContent("Live 12:36");
    await expect(canvas.queryByRole("heading", { name: "Saturday studio session" })).toBeNull();
    await expect(canvas.queryByText(/post link/i)).toBeNull();
  },
};
export const DesktopLive: Story = {
  name: "Desktop live",
  globals: { viewport: { value: "liveDesktop" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await expect(canvas.getByRole("heading", { name: "Saturday studio session" })).toBeVisible();
    await expect(canvas.getByRole("timer")).toHaveTextContent("Live 12:36");
    await expect(canvas.getAllByRole("button").map(button => button.getAttribute("aria-label") ?? button.textContent))
      .toEqual(["Turn microphone off", "End live"]);
  },
};
/** A crossed-out icon and another name, not the colour alone. */
export const MobileMicrophoneOff: Story = {
  name: "Mobile microphone off",
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "Turn microphone off" }));
    await expect(await canvas.findByRole("button", { name: "Turn microphone on" })).toBeVisible();
  },
};
export const DesktopMicrophoneOff: Story = {
  ...MobileMicrophoneOff, name: "Desktop microphone off", globals: { viewport: { value: "liveDesktop" } },
};
/** The picture gives way, and End live stays on screen. */
export const DesktopLowWindow: Story = {
  name: "Desktop low window",
  globals: { viewport: { value: "liveLow" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    const end = canvas.getByRole("button", { name: "End live" }).getBoundingClientRect();
    await expect(end.bottom).toBeLessThanOrEqual(window.innerHeight);
  },
};
export const MobileEnded: Story = {
  name: "Mobile ended",
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await endLive(canvas);
    await canvas.findByText("Live ended");
    await expect(canvas.getByText("The replay stays for 3 days from the start.")).toBeVisible();
  },
};
export const DesktopEnded: Story = {
  name: "Desktop ended",
  globals: { viewport: { value: "liveDesktop" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await endLive(canvas);
    await canvas.findByText("Live ended");
    await expect(canvas.getByText("The replay stays for 3 days from the start.")).toBeVisible();
  },
};

export const EndedArabic: Story = {
  name: "Live ended, Arabic", globals: { viewport: { value: "livePhone" } },
  beforeEach: inArabic,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(await canvas.findByLabelText("عنوان البث"), "ليلة الموسيقى");
    await userEvent.click(canvas.getByRole("button", { name: "متابعة" }));
    const start = await canvas.findByRole("button", { name: "بدء البث" });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
    await userEvent.click(await canvas.findByRole("button", { name: "إنهاء البث" }));
    const dialog = within(await within(document.body).findByRole("dialog", { name: "هل تريد إنهاء البث؟" }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "إلغاء" })).toHaveFocus());
    await userEvent.click(dialog.getByRole("button", { name: "إنهاء البث" }));
    await canvas.findByRole("heading", { name: "انتهى البث" });
    await expect(canvas.getByText("تبقى إعادة البث متاحة لمدة 3 أيام من بداية البث.")).toBeVisible();
    await expect(canvas.getByRole("link", { name: "عرض المنشور" })).toBeVisible();
  },
};

/** Nothing reached viewers, so there is no replay and no post to open. */
export const NoReplay: Story = {
  name: "Live ended, no replay", globals: { viewport: { value: "livePhone" } }, args: { failure: "no-replay" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const start = await canvas.findByRole("button", { name: "Go live" });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
    await canvas.findByText("You are live");
    await endLive(canvas);
    await canvas.findByText("No replay was saved.");
    await expect(canvas.getByRole("button", { name: "Start again" })).toBeEnabled();
    await expect(canvas.queryByRole("link", { name: "View post" })).toBeNull();
  },
};

/** Each ending has one heading, one line and one main button. */
const ending = (failure: Failure, title: string, line: string, action: string): Story["play"] => async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  if (!["camera", "no-camera", "camera-busy"].includes(failure)) {
    const start = await canvas.findByRole("button", { name: "Go live" });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
  }
  await canvas.findByRole("heading", { name: title });
  await expect(canvas.getByText(line, { exact: false })).toBeVisible();
  await expect(canvas.getByRole("button", { name: action })).toBeEnabled();
  await expect(canvas.queryByRole("button", { name: "Go live" })).toBeNull();
  await expect(canvas.queryByRole("button", { name: "End live" })).toBeNull();
};
export const LiveStopped: Story = {
  name: "Live stopped", globals: { viewport: { value: "livePhone" } }, args: { failure: "upload" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const start = await canvas.findByRole("button", { name: "Go live" });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
    await canvas.findByRole("heading", { name: "Live stopped" });
    await expect(canvas.getByText("The upload stopped.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "End live" })).toBeEnabled();
    await expect(canvasElement.querySelector("video")).toBeNull();
  },
};
export const LiveStoppedDesktop: Story = { ...LiveStopped, name: "Live stopped desktop", globals: { viewport: { value: "liveDesktop" } } };

/** The live goes on, so a failed switch is one line over the picture. */
const switchFails = (wanted: "camera" | "microphone"): Story["play"] => async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  const start = await canvas.findByRole("button", { name: "Go live" });
  await waitFor(() => expect(start).toBeEnabled());
  await userEvent.click(start);
  await canvas.findByText("You are live");
  // A computer has no camera switch.
  const flip = wanted === "camera" ? canvas.queryByRole("button", { name: "Flip camera" }) : null;
  const device = flip ? "camera" : "microphone";
  await userEvent.click(flip ?? canvas.getByRole("button", { name: "Turn microphone off" }));
  await expect(await canvas.findByText(`Couldn’t switch ${device}`)).toBeVisible();
  await expect(canvas.getByText("You are live")).toBeInTheDocument();
  await expect(canvas.getByRole("button", { name: "End live" })).toBeEnabled();
};
export const SwitchFailed: Story = {
  name: "Couldn’t switch camera", globals: { viewport: { value: "livePhone" } }, args: { failure: "switch" }, play: switchFails("camera"),
};
export const MicrophoneFailed: Story = {
  name: "Couldn’t switch microphone desktop", globals: { viewport: { value: "liveDesktop" } }, args: { failure: "switch" },
  play: switchFails("microphone"),
};
export const Reconnecting: Story = {
  name: "Reconnecting", globals: { viewport: { value: "livePhone" } }, args: { failure: "reconnecting" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const start = await canvas.findByRole("button", { name: "Go live" });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
    await expect((await canvas.findAllByText("Reconnecting"))[0]).toBeVisible();
    await expect(canvas.queryByText("You are live")).toBeNull();
    await expect(canvas.getByRole("timer")).toHaveTextContent("Live 12:36");
    await expect(canvas.getByRole("button", { name: "End live" })).toBeEnabled();
  },
};
export const ReconnectingDesktop: Story = { ...Reconnecting, name: "Reconnecting desktop", globals: { viewport: { value: "liveDesktop" } } };
export const EndConfirm: Story = {
  name: "End live?",
  globals: { viewport: { value: "livePhone" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "End live" }));
    const dialog = within(await within(document.body).findByRole("dialog", { name: "End live?" }));
    await expect(dialog.getByText("It stops for everyone.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await expect(dialog.getByRole("button", { name: "End live" })).toBeEnabled();
  },
};
export const EndConfirmDesktop: Story = { ...EndConfirm, name: "End live? desktop", globals: { viewport: { value: "liveDesktop" } } };
/** Back after the page was closed or reloaded: the same live goes on. */
export const ResumeLive: Story = {
  name: "Resume live", globals: { viewport: { value: "livePhone" } }, args: { failure: "resume" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "Saturday studio session" })).toBeVisible();
    await expect(canvas.getByText("Live stopped. Resume within 30 seconds.")).toBeVisible();
    await waitFor(() => expect(canvas.getByRole("button", { name: "Resume live" })).toBeEnabled());
    await expect(canvas.queryByRole("button", { name: "Go live" })).toBeNull();
  },
};
export const ResumeLiveDesktop: Story = { ...ResumeLive, name: "Resume live desktop", globals: { viewport: { value: "liveDesktop" } } };
export const CameraOff: Story = {
  name: "Camera is off", globals: { viewport: { value: "livePhone" } }, args: { failure: "camera" },
  play: ending("camera", "Camera is off", "Allow camera and microphone in your browser.", "Try again"),
};
export const CameraOffDesktop: Story = { ...CameraOff, name: "Camera is off desktop", globals: { viewport: { value: "liveDesktop" } } };
export const NoCamera: Story = {
  name: "No camera found", globals: { viewport: { value: "livePhone" } }, args: { failure: "no-camera" },
  play: ending("no-camera", "No camera found", "Connect a camera, then try again.", "Try again"),
};
export const CameraBusy: Story = {
  name: "Camera in use", globals: { viewport: { value: "livePhone" } }, args: { failure: "camera-busy" },
  play: ending("camera-busy", "Couldn’t start the camera", "Close other apps using it.", "Try again"),
};
export const CouldNotStart: Story = {
  name: "Couldn’t go live", globals: { viewport: { value: "livePhone" } }, args: { failure: "start" },
  play: async (context) => {
    await ending("start", "Couldn’t go live", "Try again in a moment.", "Try again")!(context);
    await expect(context.canvasElement.querySelector('[data-status-glyph="failed"]')).toBeVisible();
  },
};
export const CouldNotStartDesktop: Story = { ...CouldNotStart, name: "Couldn’t go live desktop", globals: { viewport: { value: "liveDesktop" } } };
export const ConnectionLost: Story = {
  name: "Connection didn’t come back", globals: { viewport: { value: "livePhone" } }, args: { failure: "expired" },
  play: ending("expired", "Live ended", "The connection didn’t come back.", "Done"),
};
export const CameraReplaced: Story = {
  name: "Live on another screen", globals: { viewport: { value: "livePhone" } }, args: { failure: "takeover" },
  play: ending("takeover", "Live on another screen", "You opened it there.", "Done"),
};
export const CameraStopped: Story = {
  name: "This camera stopped", globals: { viewport: { value: "livePhone" } }, args: { failure: "ended" },
  play: ending("ended", "This camera stopped", "Close Live to check the stream.", "Close"),
};
export const CaptureUnavailable: Story = {
  name: "Unsupported browser after checkout",
  globals: { viewport: { value: "livePhone" } },
  args: { failure: "encoder", paid: true },
  play: async (context) => {
    await ending("encoder", "Can’t stream from this browser", "Don’t pay again. Open it on another device with this account.", "Close")!(context);
    await expect(within(context.canvasElement).getByRole("link", { name: "View payment" })).toHaveAttribute(
      "href", "https://gnosisscan.io/tx/0x" + "6".repeat(64),
    );
  },
};
export const CaptureUnavailableDesktop: Story = {
  ...CaptureUnavailable, name: "Unsupported browser after checkout desktop", globals: { viewport: { value: "liveDesktop" } },
};
export const CaptureUnavailableArabic: Story = {
  ...CaptureUnavailable, name: "Unsupported browser after checkout, Arabic", beforeEach: inArabic,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const start = await canvas.findByRole("button", { name: "بدء البث" });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
    await expect(await canvas.findByRole("heading", { name: "لا يمكن البث من هذا المتصفح" })).toBeVisible();
    await expect(canvas.getByText("لا تدفع مرة أخرى. افتحه على جهاز آخر بهذا الحساب.")).toBeVisible();
    await expect(canvas.getByRole("link", { name: "عرض الدفعة" })).toBeVisible();
  },
};
/** Back to a paid live, on a browser that can't stream. The server names no payment here. */
export const ResumeUnavailable: Story = {
  name: "Unsupported browser on resume", globals: { viewport: { value: "livePhone" } }, args: { failure: "resume-encoder" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const resume = await canvas.findByRole("button", { name: "Resume live" });
    await waitFor(() => expect(resume).toBeEnabled());
    await userEvent.click(resume);
    await expect(await canvas.findByRole("heading", { name: "Can’t stream from this browser" })).toBeVisible();
    await expect(canvas.getByText("Don’t pay again. Open it on another device with this account.")).toBeVisible();
    await expect(canvas.queryByRole("link", { name: "View payment" })).toBeNull();
  },
};
export const CameraOffArabic: Story = {
  ...CameraOff, name: "Camera is off, Arabic", beforeEach: inArabic,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "الكاميرا متوقفة" })).toBeVisible();
    await expect(canvas.getByText("اسمح بالكاميرا والميكروفون في متصفحك.")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "حاول مرة أخرى" })).toBeVisible();
  },
};

// Live chat (Paper Flows/Live/Chat, a2OD9). It never leaves the page here.
const labels = (canvas: ReturnType<typeof within>) =>
  canvas.getAllByRole("button").map((button: HTMLElement) => button.getAttribute("aria-label") ?? button.textContent);
/** The chat comes with the live. */
export const MobileChat: Story = {
  name: "Mobile chat", globals: { viewport: { value: "livePhone" } }, args: { chat: true },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await expect(within(canvas.getByRole("log", { name: "Chat" })).getByText("Host")).toBeVisible();
    // End live stands where it does without a chat.
    await expect(labels(canvas)).toEqual(["End live", "Flip camera", "Turn microphone off", "Hide chat"]);
    const end = canvas.getByRole("button", { name: "End live" }).getBoundingClientRect();
    await expect(end.bottom).toBeLessThan(80);
  },
};
export const MobileChatWriting: Story = {
  ...MobileChat, name: "Mobile chat, writing",
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    const field = canvas.getByRole("textbox", { name: "Say something" });
    await userEvent.type(field, "Thanks for coming, everyone{Enter}");
    await expect(await within(canvas.getByRole("log", { name: "Chat" })).findByText("Thanks for coming, everyone")).toBeVisible();
    await expect(canvas.getAllByText("Host")).toHaveLength(2);
    await userEvent.type(field, "Next one is new");
    await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  },
};
/** The camera's picture is the same element before and after, so it never stops. */
export const MobileChatHidden: Story = {
  ...MobileChat, name: "Mobile chat, hidden",
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    const video = canvasElement.querySelector("video"), end = canvas.getByRole("button", { name: "End live" }), top = end.getBoundingClientRect().top;
    await userEvent.click(canvas.getByRole("button", { name: "Hide chat" }));
    await expect(await canvas.findByRole("button", { name: "Show chat" })).toBeVisible();
    await expect(canvas.queryByRole("log")).toBeNull();
    await expect(canvasElement.querySelector("video")).toBe(video);
    await expect(end.getBoundingClientRect().top).toBe(top);
  },
};
/** A small phone held sideways, with the longest chat: every control can still be pressed. */
export const SidewaysChat: Story = {
  name: "Sideways chat", globals: { viewport: { value: "liveSideways" } }, args: { chat: "full" },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await expect(canvas.getByRole("log", { name: "Chat" }).querySelectorAll("[data-live-chat-message]")).toHaveLength(50);
  },
};
export const DesktopChat: Story = {
  ...MobileChat, name: "Desktop chat", globals: { viewport: { value: "liveDesktop" } },
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await expect(canvas.getByRole("region", { name: "Chat" })).toBeVisible();
    await expect(labels(canvas)).toEqual(["Turn microphone off", "Hide chat", "End live"]);
  },
};
export const DesktopChatWriting: Story = {
  ...DesktopChat, name: "Desktop chat, writing",
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    await userEvent.type(canvas.getByRole("textbox", { name: "Say something" }), "Thanks for coming");
    await expect(canvas.getByRole("button", { name: "Send" })).toBeVisible();
  },
};
export const DesktopChatHidden: Story = {
  ...DesktopChat, name: "Desktop chat, hidden",
  play: async ({ canvasElement }) => {
    const canvas = await goLive(canvasElement);
    const video = canvasElement.querySelector("video");
    await userEvent.click(canvas.getByRole("button", { name: "Hide chat" }));
    await expect(await canvas.findByRole("button", { name: "Show chat" })).toBeVisible();
    await expect(canvas.queryByRole("region", { name: "Chat" })).toBeNull();
    await expect(canvasElement.querySelector("video")).toBe(video);
  },
};
