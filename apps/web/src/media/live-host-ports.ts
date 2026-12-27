import { liveFetch } from "../live/member-live.ts";
import { liveClient } from "./live-client.ts";
import type { ServerClock } from "./live-site-time.ts";
import type { LiveBroadcastPorts } from "./live-broadcast.tsx";

/** Browser camera, same-origin Live API and capture for the host flow. */
export function browserLivePorts(csrf: () => string, clock?: ServerClock): LiveBroadcastPorts {
  return {
    openPreview: (options) =>
      navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: options?.facingMode ?? "user",
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: options?.audio ?? true,
      }).catch(async (failure: unknown) => {
        // The browser gives one name for both devices. Its list tells which.
        if (failure instanceof DOMException && failure.name === "NotFoundError") {
          const devices = await navigator.mediaDevices.enumerateDevices?.().catch(() => []) ?? [];
          if (devices.some(({ kind }) => kind === "videoinput") && !devices.some(({ kind }) => kind === "audioinput"))
            throw new Error("live_no_microphone");
        }
        throw failure;
      }),
    ...liveClient(csrf, (path, init) => liveFetch(String(path), init), clock),
    checkCapture: async (stream) => {
      // Browsers may cache a rejected module import for this document.
      const { checkLiveCapture } = await import("./live-capture.ts").catch(() => {
        throw new Error("live_recorder_load_failed");
      });
      await checkLiveCapture(stream);
    },
    startCapture: async (input) => {
      const { startLiveCapture } = await import("./live-capture.ts");
      return startLiveCapture(input);
    },
  };
}
