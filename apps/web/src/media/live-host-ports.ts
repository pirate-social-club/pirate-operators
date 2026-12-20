import { liveClient } from "./live-client.ts";
import type { LiveBroadcastPorts } from "./live-broadcast.tsx";

/** Browser camera, same-origin Live API and capture for the host flow. */
export function browserLivePorts(csrf: () => string): LiveBroadcastPorts {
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
      }),
    ...liveClient(csrf),
    checkCapture: async (stream) => {
      const { checkLiveCapture } = await import("./live-capture.ts");
      await checkLiveCapture(stream);
    },
    startCapture: async (input) => {
      const { startLiveCapture } = await import("./live-capture.ts");
      return startLiveCapture(input);
    },
  };
}
