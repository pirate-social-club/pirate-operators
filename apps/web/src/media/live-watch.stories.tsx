import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fireEvent, fn, userEvent, waitFor, within } from "storybook/test";
import type { PublicLiveBroadcastView } from "../../../../packages/community/live.ts";
import { LiveWatchPage } from "./live-watch.tsx";

const postId = "0x" + "ab".repeat(32);
const authorId = "0x" + "cd".repeat(32);
const slug = "saturday-studio-session-abababab";

// Stands in for the phone's own player with a picture on screen: no file is read.
function phonePlayer(position = 60, edge = 72, options: { refuse?: boolean; wide?: boolean } = {}) {
  const video = HTMLMediaElement.prototype;
  const ranges = { length: 1, start: () => 0, end: () => edge };
  let currentTime = position;
  let paused = true;
  let refused = false;
  let filling: Element | null = null;
  const stand: Record<string, PropertyDescriptor> = {
    canPlayType: { value: () => "maybe" },
    src: { get: () => "", set: () => undefined },
    readyState: { get: () => 4 },
    seekable: { get: () => ranges },
    duration: { get: () => edge },
    currentTime: { get: () => currentTime, set: (at: number) => { currentTime = at; } },
    paused: { get: () => paused },
    play: {
      value(this: HTMLMediaElement) {
        // The page plays again on "loadeddata" while the player is paused.
        const picture = () => {
          if (options.wide) this.dispatchEvent(new Event("loadedmetadata"));
          this.dispatchEvent(new Event("loadeddata"));
        };
        if (options.refuse) {
          if (!refused) queueMicrotask(picture);
          refused = true;
          return Promise.reject(new DOMException("A tap first", "NotAllowedError"));
        }
        if (paused) queueMicrotask(picture);
        paused = false;
        return Promise.resolve();
      },
    },
    pause: {
      value(this: HTMLMediaElement) {
        if (paused) return;
        paused = true;
        this.dispatchEvent(new Event("pause"));
      },
    },
  };
  const held: [object, string, PropertyDescriptor | undefined][] = [];
  const replace = (target: object, key: string, next: PropertyDescriptor) => {
    held.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
    Object.defineProperty(target, key, { configurable: true, ...next });
  };
  for (const [key, next] of Object.entries(stand)) replace(video, key, next);
  if (options.wide) {
    replace(HTMLVideoElement.prototype, "videoWidth", { get: () => 1280 });
    replace(HTMLVideoElement.prototype, "videoHeight", { get: () => 720 });
  }
  for (const key of ["MediaSource", "ManagedMediaSource", "WebKitMediaSource"])
    replace(window, key, { value: undefined });
  // A browser fills the screen only for a real press, so the picture fills the page here.
  replace(document, "fullscreenEnabled", { get: () => true });
  replace(document, "fullscreenElement", { get: () => filling });
  replace(Element.prototype, "requestFullscreen", {
    value(this: HTMLElement) {
      filling = this;
      for (const [name, size] of [["position", "fixed"], ["inset", "0"], ["width", "100%"], ["height", "100%"], ["z-index", "9999"]] as const)
        this.style.setProperty(name, size, "important");
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    },
  });
  return () => {
    for (const [target, key, was] of held.reverse()) {
      if (was) Object.defineProperty(target, key, was);
      else delete (target as Record<string, unknown>)[key];
    }
  };
}

// The viewer polls the same metadata endpoint until unmount. Intercept only
// this fixture's request and restore fetch on story teardown.
function replay(
  state: "replay" | "playing" | "mic-off" | "behind" | "preparing" | "expired" | "unavailable" | "gone" | "recover-preparing" | "interrupted" | "reconnecting"
    | "starting" | "refused" | "wide" | "ends",
) {
  return () => {
    const pending = state === "preparing" || state === "recover-preparing";
    const isInterrupted = state === "interrupted" || state === "reconnecting" || state === "mic-off" || state === "behind" || state === "playing" ||
      state === "starting" || state === "refused" || state === "wide" || state === "ends";
    const now = Date.now();
    const playing = state === "replay" || state === "playing" || state === "mic-off" || state === "behind" ||
      state === "refused" || state === "wide" || state === "ends";
    const endedAtMs = now - (pending ? 60_000 : playing ? 3_600_000 : 4 * 86_400_000);
    const broadcast: PublicLiveBroadcastView = isInterrupted
      ? {
          schema: "pirate.community-live-broadcast/1",
          communityId: "catalog-community",
          postId,
          slug,
          postPath: "/posts/" + slug + "/",
          title: "Saturday studio session",
          authorId,
          state: "live",
          interrupted: state === "interrupted",
          ...(state === "mic-off" ? { micOff: true as const } : {}),
          startedAtMs: now - 10 * 60_000,
          replayUntilMs: now + 72 * 3_600_000,
          playlistPath: "live.m3u8",
          reportUrl: "https://reports.example/",
        }
      : {
          schema: "pirate.community-live-broadcast/1",
          communityId: "catalog-community",
          postId,
          slug,
          postPath: "/posts/" + slug + "/",
          title: "Saturday studio session",
          authorId,
          state: "ended",
          replayPending: pending,
          startedAtMs: endedAtMs - (playing ? 42 : 60) * 60_000,
          endedAtMs,
          replayUntilMs: endedAtMs + 72 * 3_600_000,
          playlistPath: "live.m3u8",
        };
    const stopPlayer = playing ? phonePlayer(state === "behind" ? 10 : 60, 72,
      { refuse: state === "refused", wide: state === "wide" }) : undefined;
    let attempts = 0;
    const original = window.fetch;
    const playlistUrl = "/api/public/live/" + postId + "/live.m3u8";
    const originalXhrOpen = XMLHttpRequest.prototype.open;
    const originalXhrSend = XMLHttpRequest.prototype.send;
    const heldRequests = new WeakSet<XMLHttpRequest>();
    if (isInterrupted) {
      XMLHttpRequest.prototype.open = function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        ...rest: unknown[]
      ) {
        if (String(url).endsWith(playlistUrl)) heldRequests.add(this);
        return (originalXhrOpen as (...args: unknown[]) => void).call(
          this,
          method,
          url,
          ...rest,
        );
      };
      XMLHttpRequest.prototype.send = function (
        this: XMLHttpRequest,
        body?: Document | XMLHttpRequestBodyInit | null,
      ) {
        if (heldRequests.has(this)) return;
        return originalXhrSend.call(this, body);
      };
    }
    window.fetch = async (input, init) => {
      if (String(input).startsWith("/api/public/authors?")) return Response.json({
        schema: "pirate.community-profile-list/1", communityId: "catalog-community", profiles: [{
          schema: "pirate.community-profile/1", communityId: "catalog-community", authorId, revision: 1,
          displayName: "harbor.pirate", bio: null, avatarRef: null, coverRef: null,
        }],
      });
      if (input !== "/api/public/live/" + postId) return original(input, init);
      attempts += 1;
      if (state === "unavailable") return Response.json({ error: "service_unavailable" }, { status: 503 });
      if (state === "reconnecting" && attempts > 1) throw new TypeError("Failed to fetch");
      if (state === "gone") return Response.json({ error: "live_broadcast_not_found" }, { status: 404 });
      if (state === "recover-preparing" && attempts === 1) {
        return Response.json({ error: "service_unavailable" }, { status: 503 });
      }
      if (state === "ends" && attempts > 1)
        return Response.json({ broadcast: { ...broadcast, state: "ended", interrupted: false, endedAtMs: now } });
      return Response.json({ broadcast });
    };
    return () => {
      stopPlayer?.();
      window.fetch = original;
      if (isInterrupted) {
        XMLHttpRequest.prototype.open = originalXhrOpen;
        XMLHttpRequest.prototype.send = originalXhrSend;
      }
    };
  };
}

const meta = {
  title: "Live/Screens/Watch",
  tags: ["screen"],
  component: LiveWatchPage,
  args: { postId, onBack: fn() },
  parameters: {
    layout: "fullscreen",
    viewport: {
      options: {
        watchPhone: { name: "Watch phone", styles: { width: "390px", height: "844px" } },
        watchDesktop: { name: "Watch desktop", styles: { width: "1280px", height: "900px" } },
      },
    },
  },
} satisfies Meta<typeof LiveWatchPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Like a video in the feed, with a line that can be dragged. */
export const Replay: Story = {
  beforeEach: replay("replay"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("slider", { name: "Position" }, { timeout: 5_000 })).toBeVisible();
    await expect(await canvas.findByText("harbor.pirate")).toBeVisible();
    await expect(canvas.queryByText(/until/)).toBeNull();
    await expect(canvas.queryByText("Preparing recording")).toBeNull();
  },
};

/** Only the spinner. A screen reader is told what it waits for. */
export const Starting: Story = {
  globals: { viewport: { value: "watchPhone" } },
  beforeEach: replay("starting"),
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText("Preparing live video")).toHaveClass("sr-only");
  },
};

/** The browser starts nothing before a tap. */
export const PlaybackRefused: Story = {
  globals: { viewport: { value: "watchPhone" } },
  beforeEach: replay("refused"),
  play: async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole("button", { name: "Play" }, { timeout: 5_000 })).toBeVisible();
  },
};

/** Somebody who was watching is offered the replay. */
export const LiveEnded: Story = {
  globals: { viewport: { value: "watchPhone" } },
  beforeEach: replay("ends"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvasElement.querySelector("[data-live-watch]")).toHaveAttribute("data-live-broadcast-state", "ended"),
      { timeout: 10_000 });
    canvasElement.querySelector("video")!.dispatchEvent(new Event("ended"));
    await expect(await canvas.findByRole("heading", { name: "Live ended" })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Watch replay" })).toBeEnabled();
  },
};

export const ReplayPaused: Story = {
  globals: { viewport: { value: "watchPhone" } },
  beforeEach: replay("replay"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("slider", { name: "Position" }, { timeout: 5_000 });
    await userEvent.click(canvasElement.querySelector("video")!);
    await expect(await canvas.findByRole("button", { name: "Play" })).toBeVisible();
  },
};

/** A finger holds the line: only the picture, the line and the time show. */
export const ReplayDragged: Story = {
  globals: { viewport: { value: "watchPhone" } },
  beforeEach: replay("replay"),
  play: async ({ canvasElement }) => {
    const line = await within(canvasElement).findByRole("slider", { name: "Position" }, { timeout: 5_000 });
    // No real finger is down here, so there is none to capture.
    line.setPointerCapture = () => undefined;
    const box = line.getBoundingClientRect();
    await fireEvent.pointerDown(line, { pointerId: 1, button: 0, clientX: box.left + box.width / 2, clientY: box.top + 12 });
    await waitFor(() => expect(line.getAttribute("aria-valuenow")).toMatch(/^3[56]$/));
    await waitFor(() => expect(within(canvasElement).queryByRole("button", { name: "Back" })).toBeNull());
  },
};

/** A camera held sideways, on a computer. */
export const WideLive: Story = {
  globals: { viewport: { value: "watchDesktop" } },
  beforeEach: replay("wide"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "Tap for sound" }, { timeout: 5_000 })).toBeVisible();
    const box = canvasElement.querySelector("video")!.getBoundingClientRect();
    await expect(box.width).toBeGreaterThan(box.height);
  },
};

export const ComputerControls: Story = {
  globals: { viewport: { value: "watchDesktop" } },
  beforeEach: replay("replay"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("slider", { name: "Position" }, { timeout: 5_000 });
    await userEvent.hover(canvasElement.querySelector("video")!);
    for (const name of ["Pause", "Unmute", "Full screen"])
      await waitFor(() => expect(canvas.getByRole("button", { name })).toBeVisible());
  },
};

export const FullScreen: Story = {
  globals: { viewport: { value: "watchDesktop" } },
  beforeEach: replay("replay"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("slider", { name: "Position" }, { timeout: 5_000 });
    await userEvent.hover(canvasElement.querySelector("video")!);
    const fill = canvas.getByRole("button", { name: "Full screen" });
    await waitFor(() => expect(getComputedStyle(fill).pointerEvents).toBe("auto"));
    await userEvent.click(fill);
    await expect(await canvas.findByRole("button", { name: "Exit full screen" })).toBeInTheDocument();
  },
};

/** The silence is meant: the host turned the microphone off. */
export const MicOff: Story = {
  beforeEach: replay("mic-off"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Mic off")).toBeVisible();
  },
};

/** The browser keeps the sound back until a tap. */
export const TapForSound: Story = {
  beforeEach: replay("playing"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Tap for sound" }, { timeout: 5_000 }));
    await expect(canvas.queryByRole("button", { name: "Tap for sound" })).toBeNull();
    await expect(canvas.getByRole("status")).toHaveTextContent("Live");
  },
};

/** The page's words in Arabic, and Report in its menu. */
export const MenuArabic: Story = {
  args: { locale: "ar" },
  beforeEach: replay("playing"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement), page = within(canvasElement.ownerDocument.body);
    await expect(await canvas.findByText("اضغط لتشغيل الصوت", {}, { timeout: 5_000 })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "خيارات أخرى" }));
    await expect(await page.findByRole("link", { name: "إبلاغ" })).toBeVisible();
  },
};

/** The phone's own player, after a pause: it does not return by itself. */
export const BackToLive: Story = {
  beforeEach: replay("behind"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "Back to live" }, { timeout: 5_000 })).toBeVisible();
  },
};

export const PreparingReplay: Story = {
  beforeEach: replay("preparing"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Preparing the replay")).toBeVisible();
    await expect(canvas.getByText("It shows here when it’s ready.")).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Saturday studio session" })).toBeVisible();
  },
};

export const ExpiredReplay: Story = {
  beforeEach: replay("expired"),
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "This replay has ended" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Back" }));
    await expect(args.onBack).toHaveBeenCalledOnce();
  },
};

export const Unavailable: Story = {
  beforeEach: replay("unavailable"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Live post unavailable");
    await expect(canvas.getByText("This post could not be loaded here.")).toBeVisible();
    const retry = canvas.getByRole("button", { name: "Try again" });
    await expect(retry).toBeEnabled();
    await userEvent.click(retry);
    const restored = await canvas.findByRole("button", { name: "Try again" });
    await expect(restored).toHaveFocus();
  },
};

/** A deleted song's link opens here too: only the server knows what it was. */
export const Gone: Story = {
  beforeEach: replay("gone"),
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("heading", { name: "This post is gone" })).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Try again" })).toBeNull();
    await expect(canvas.queryByText("Live")).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Back" }));
    await expect(args.onBack).toHaveBeenCalledOnce();
  },
};

export const UnavailableRecovery: Story = {
  beforeEach: replay("recover-preparing"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Live post unavailable");
    await userEvent.click(canvas.getByRole("button", { name: "Try again" }));
    await expect(await canvas.findByText("Preparing the replay")).toBeVisible();
  },
};

export const UnavailableArabic: Story = {
  args: { locale: "ar" },
  beforeEach: replay("unavailable"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvasElement.ownerDocument.documentElement).toHaveAttribute("dir", "ltr");
    const alert = await canvas.findByRole("alert");
    await expect(alert).toHaveAttribute("lang", "ar");
    await expect(alert).toHaveAttribute("dir", "rtl");
    await expect(alert).toHaveTextContent("منشور البث المباشر غير متاح");
    await expect(canvas.getByText("تعذّر تحميل هذا المنشور هنا.")).toBeVisible();
    const retry = canvas.getByRole("button", { name: "حاول مرة أخرى" });
    await expect(retry).toHaveAttribute("lang", "ar");
    await expect(retry).toHaveAttribute("dir", "rtl");
    await expect(retry).toBeEnabled();
    await userEvent.click(retry);
    const restored = await canvas.findByRole("button", { name: "حاول مرة أخرى" });
    await expect(restored).toHaveFocus();
  },
};

/** The viewer's own connection is gone: it is not called live. */
export const Reconnecting: Story = {
  beforeEach: replay("reconnecting"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("Reconnecting", {}, { timeout: 10_000 })).toBeVisible();
    await expect(canvas.queryByText("Live")).toBeNull();
  },
};

export const InterruptedArabic: Story = {
  args: { locale: "ar" },
  beforeEach: replay("interrupted"),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvasElement.ownerDocument.documentElement).toHaveAttribute("dir", "ltr");
    await expect(
      await canvas.findByRole("heading", { name: "Saturday studio session" }),
    ).toBeVisible();
    const interrupted = await canvas.findByText("انقطع البث المباشر");
    await expect(interrupted).toBeVisible();
    await expect(interrupted).toHaveAttribute("lang", "ar");
    await expect(interrupted).toHaveAttribute("dir", "rtl");
  },
};
