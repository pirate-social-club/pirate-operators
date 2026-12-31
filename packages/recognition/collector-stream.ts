import { insist, MAX_AUDIO_BYTES } from "../community/common.ts";

const frameBytes = 64 * 1024;

// Site side. The canonical producer can supply the entire recording in one
// read. Keep its remainder here and send only independently backed frames.
export function collectorFrames(body: ReadableStream<Uint8Array>, settled?: () => void) {
  const reader = body.getReader();
  let remaining: Uint8Array | undefined;
  let stopped = false;
  return {
    async read() {
      while (!remaining?.length) {
        const part = await reader.read();
        if (stopped || part.done) return null;
        remaining = part.value;
      }
      const frame = new Uint8Array(remaining.subarray(0, frameBytes));
      remaining = remaining.length > frameBytes ? remaining.subarray(frameBytes) : undefined;
      return frame;
    },
    stop(reason?: unknown) {
      // A second cancel or reader.closed can resolve while the producer is still stopping.
      if (stopped) return;
      stopped = true;
      remaining = undefined;
      const cancelled = reader.cancel(reason).catch(() => {});
      if (settled) void cancelled.then(settled);
      reader.releaseLock();
    },
  };
}

// Pull from the local producer or the waiting Worker's mailbox. Never queue
// frames or replay a partial body.
export function collectorRelay() {
  const stats = { buffers: 0, bytes: 0, peakBuffers: 0, peakBytes: 0, sentBytes: 0 };

  function stream(source: ReturnType<typeof collectorFrames>, audio: boolean, signal: AbortSignal, release: () => void) {
    const maximum = audio ? MAX_AUDIO_BYTES : 1024 * 1024;
    let sent = 0;
    let closed = false;
    let abort: () => void;
    function finish(reason?: unknown) {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", abort);
      source.stop(reason);
      release();
    }
    return new ReadableStream<Uint8Array>({
      start(controller) {
        abort = () => {
          controller.error(signal.reason);
          finish(signal.reason);
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      },
      async pull(controller) {
        try {
          const frame = await source.read();
          if (closed) return;
          if (!frame) {
            controller.close();
            finish();
            return;
          }
          // Count backing stores, not just views. With zero high water mark
          // enqueue transfers the frame directly to a pending reader.
          const size = frame.buffer.byteLength;
          stats.buffers++;
          stats.bytes += size;
          stats.peakBuffers = Math.max(stats.peakBuffers, stats.buffers);
          stats.peakBytes = Math.max(stats.peakBytes, stats.bytes);
          try {
            insist(size <= frameBytes && frame.length > 0, "collector_frame_invalid", 503);
            insist(sent + frame.length <= maximum, "canonical_response_too_large", 503);
            controller.enqueue(frame);
            sent += frame.length;
            stats.sentBytes += frame.length;
          } finally {
            stats.buffers--;
            stats.bytes -= size;
          }
        } catch (error) {
          controller.error(error);
          finish(error);
        }
      },
      cancel: finish,
    }, { highWaterMark: 0 });
  }

  return { stream, stats };
}
