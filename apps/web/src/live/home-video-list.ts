import { earlyRead } from "./early-read.ts";
import { memberFetch, publicService } from "./member-service.ts";

const path = "/api/media/feed";
interface ListRead {
  at: number;
  stop: AbortController;
  answer: Promise<Response>;
  finished: Promise<void>;
}

/** Home can remount on a different link. The community page still owns the
 * same first list, including the request that left before the app ran. */
export function homeVideoList() {
  let current: ListRead | undefined, early: ListRead | undefined;

  function start(
    send: (signal: AbortSignal) => Promise<Response>,
    parent?: AbortSignal | null,
    stop = new AbortController(),
  ) {
    const previous = current;
    previous?.stop.abort();
    const signal = parent ? AbortSignal.any([parent, stop.signal]) : stop.signal;
    let started = false;
    const answer = (async () => {
      if (previous) await previous.finished;
      // A newer caller or the existing media deadline can cancel a queued read.
      signal.throwIfAborted();
      started = true;
      return send(signal);
    })();
    // Observe the transport all the way through the body, independently of
    // the client's timeout race. Leave the original response for its reader.
    const finished = answer.then(response =>
      response.clone().body?.pipeTo(new WritableStream()),
    ).catch(() => undefined).then(async () => {
      // Let the browser process cancellation before handing off the list.
      if (started && signal.aborted) await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (current?.stop === stop) current = undefined;
    });
    current = { at: performance.now(), stop, answer, finished };
    return current;
  }

  function discard() {
    early?.stop.abort();
    early = undefined;
  }

  const transport: typeof fetch = (input, init) => {
    // A linked video or a cursor page is a different request.
    if (input !== publicService + path) return fetch(input, init);
    const first = early;
    early = undefined;
    const signal = init?.signal;
    if (first && performance.now() - first.at < 30_000 && !signal?.aborted) {
      signal?.addEventListener("abort", () => first.stop.abort(signal.reason), { once: true });
      return first.answer;
    }
    first?.stop.abort();
    return start(signal => fetch(input, { ...init, signal }), init?.signal).answer;
  };

  return {
    preload(home: boolean) {
      // The fragment may already have changed since the early script ran.
      const stop = new AbortController();
      const pending = earlyRead(path, stop.signal);
      if (pending || home)
        early = start(signal => pending ?? memberFetch(path, { credentials: "same-origin", signal }), undefined, stop);
    },
    community(input: RequestInfo | URL, init?: RequestInit) {
      // Only the separate service already omitted credentials on the preload.
      if (!publicService && input === path) discard();
      return transport(input, init);
    },
    discard,
    transport,
    dispose() {
      discard();
      current?.stop.abort();
    },
  };
}
