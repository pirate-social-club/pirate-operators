import { SONG_BYTES } from "./community-contracts.ts";

const stallMs = 15_000, totalMs = 120_000;

// Start before the address check. Headers and empty chunks are not progress.
export async function readTrack(
  source: "instrumental" | { guideBytes: number },
  parent: AbortSignal,
  request: (signal: AbortSignal) => Promise<Response>,
): Promise<Blob> {
  parent.throwIfAborted();
  const timeout = new AbortController();
  const signal = AbortSignal.any([parent, timeout.signal]);
  const first = source === "instrumental" ? 25_000 : 30_000;
  const start = performance.now();
  let deadline = start + first;
  const expire = () => timeout.abort(new DOMException("Audio read timed out", "TimeoutError"));
  const total = setTimeout(expire, totalMs);
  let idle = setTimeout(expire, first);
  function check() {
    // A queued read can settle ahead of a delayed timer task.
    const now = performance.now();
    if (now >= deadline || now >= start + totalMs) expire();
    signal.throwIfAborted();
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  async function collect(limit: number, audio: boolean) {
    if (!reader) throw new Error("Missing audio response body.");
    const bytes = new Uint8Array(limit);
    let length = 0;
    for (;;) {
      const part = await reader.read();
      check();
      if (part.done) return bytes.subarray(0, length);
      if (!part.value.byteLength) continue;
      if (part.value.byteLength > limit - length)
        throw new Error("Audio exceeded the allowed size.");
      bytes.set(part.value, length);
      length += part.value.byteLength;
      if (audio) {
        clearTimeout(idle);
        deadline = performance.now() + stallMs;
        idle = setTimeout(expire, stallMs);
      }
    }
  }

  let refusal: number | undefined;
  async function download() {
    const reply = await request(signal);
    if (signal.aborted) {
      void reply.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    reader = reply.body?.getReader();
    if (!reply.ok && source === "instrumental") refusal = reply.status;
    check();
    if (refusal !== undefined) {
      // Keep the refusal status even if its bounded JSON body is malformed.
      const code = await collect(1024 * 1024, false)
        .then(bytes => JSON.parse(new TextDecoder().decode(bytes))?.error)
        .catch(() => undefined);
      throw Object.assign(new Error(), { status: reply.status, code });
    }
    if (reply.status !== 200 || (source === "instrumental" && reply.headers.get("content-type") !== "audio/mpeg"))
      throw new Error("Audio is unavailable.");
    const declared = reply.headers.get("content-length");
    const advertised = declared === null ? undefined : Number(declared);
    const size = source === "instrumental" ? advertised : source.guideBytes;
    if (declared !== null && (!/^\d+$/.test(declared) || advertised !== size))
      throw new Error("Unexpected audio size.");
    if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > SONG_BYTES))
      throw new Error("Unexpected audio size.");
    const bytes = await collect(size ?? SONG_BYTES, true);
    if (!bytes.length || (size !== undefined && bytes.length !== size))
      throw new Error("Incomplete audio response.");
    return new Blob([bytes], { type: "audio/mpeg" });
  }

  // Do not wait for a guard or a stream's underlying cancellation to settle.
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const file = await Promise.race([stopped, download()]);
    signal.throwIfAborted();
    return file;
  } catch (error) {
    if (refusal !== undefined && timeout.signal.aborted)
      throw Object.assign(new Error(), { status: refusal });
    throw error;
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
    signal.removeEventListener("abort", stop);
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
