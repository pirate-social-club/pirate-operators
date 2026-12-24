const LASTS_MS = 30_000;
const reads = new Map<string, { answer: Promise<Response>; at: number }>();

/** Sends a read that an opening page surely needs, while the page is still being
 * loaded. Only for a GET that the session cookie alone answers. */
export function readEarly(path: string) {
  const answer = fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  answer.catch(() => undefined);
  reads.set(path, { answer, at: performance.now() });
}
/** That answer, once and soon. A refusal or a failure is no answer: whoever
 * asks then sends its own request, and that one decides. */
export async function takeEarly(path: string, signal?: AbortSignal | null) {
  const early = reads.get(path);
  reads.delete(path);
  if (!early || performance.now() - early.at > LASTS_MS) return undefined;
  let stop!: () => void;
  const stopped = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await Promise.race([early.answer.catch(() => undefined), stopped]);
    return response?.ok ? response : undefined;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
/** Another account may be signed in now. */
export const dropEarly = () => reads.clear();
