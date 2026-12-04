import { hashText, insist, object } from "../community/common.ts";
import { atStage } from "./failure-stage.ts";

export interface ProviderResponse {
  status: number;
  contentType: string;
  requestId: string | null;
  body: string;
  bodySha256: string;
}
export interface ProviderTransport {
  request(request: Request): Promise<Response>;
}
export const providerFetch: ProviderTransport = {
  request: (request) => fetch(request),
};

/** Deadline clock. Production uses the platform timer; tests advance a fake one. */
export interface ProviderDeadlineTimer {
  set(expire: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
export const providerDeadlineTimer: ProviderDeadlineTimer = {
  set: (expire, ms) => setTimeout(expire, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
/** A bounded send. `before` runs the caller's final authorization and
 * freshness checks against the already prepared request, and the outbound
 * request is built. `commit` then journals the send. The deadline is armed
 * immediately before the request is handed to the transport, with nothing
 * awaited between them, so neither the checks nor the journal spend it. It
 * stays armed until the whole response body has been read. Caller
 * cancellation (signal) aborts the same send. */
export interface ProviderDispatch {
  deadlineMs: number;
  before?: () => Promise<void>;
  /** Journals the send. A failure before or inside commit sent nothing. */
  commit?: () => Promise<void>;
  /** A synchronous final check after commit, immediately before the deadline
   * is armed and the transport is called. A throw is a proven pre-send failure. */
  handoff?: () => void;
  /** Undoes a successful commit when the handoff check or arming the deadline
   * failed, which is before the transport is called. Never called once the
   * transport has been called. If it fails, the send stays journaled. */
  release?: () => Promise<void>;
  signal?: AbortSignal;
  timer?: ProviderDeadlineTimer;
}

/** One send only. The caller durably marks running before entry and retains
 * the response before interpreting it. Unknown sends are never auto-retried.
 * Failures are marked with the stage they left: dispatch, response_body or
 * receipt_persistence. */
export async function providerRequest(
  request: Request,
  transport: ProviderTransport,
  received: (response: ProviderResponse) => Promise<void>,
  maxBytes = 1024 * 1024,
  dispatch?: ProviderDispatch,
): Promise<ProviderResponse> {
  let response: Response, body: string;
  if (!dispatch) {
    response = await atStage("dispatch", () => transport.request(request));
    body = await atStage("response_body", () => readBody(response, maxBytes));
  } else {
    if (dispatch.before) await dispatch.before();
    dispatch.signal?.throwIfAborted();
    const timer = dispatch.timer ?? providerDeadlineTimer;
    const { deadline, signal, outbound } = await atStage(
      "dispatch_prepare",
      async () => {
        const deadline = new AbortController(),
          signal = AbortSignal.any([
            deadline.signal,
            ...(request.signal ? [request.signal] : []),
            ...(dispatch.signal ? [dispatch.signal] : []),
          ]);
        return { deadline, signal, outbound: new Request(request, { signal }) };
      },
    );
    if (dispatch.commit) await dispatch.commit();
    let handle: unknown;
    try {
      dispatch.handoff?.();
      handle = timer.set(
        () =>
          deadline.abort(
            new DOMException("provider deadline exceeded", "TimeoutError"),
          ),
        dispatch.deadlineMs,
      );
    } catch (error) {
      // The transport was not called. The innermost stage wins, so a failed
      // release reports itself and the send stays journaled, and a handoff
      // check keeps its own stage.
      await atStage("dispatch_prepare", async () => {
        if (dispatch.release) await dispatch.release();
        throw error;
      });
    }
    try {
      let sending: Promise<Response>;
      try {
        sending = transport.request(outbound);
      } catch (error) {
        sending = Promise.reject(error);
      }
      // A response that arrives after the deadline is never read.
      sending.then(
        (late) => {
          if (signal.aborted) void late.body?.cancel().catch(() => {});
        },
        () => {},
      );
      response = await atStage("dispatch", () =>
        untilAborted(sending, signal),
      );
      body = await atStage("response_body", () =>
        readBody(response, maxBytes, signal),
      );
    } finally {
      timer.clear(handle);
    }
  }
  const receipt = {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    requestId: response.headers.get("x-request-id")?.slice(0, 256) ?? null,
    body,
    bodySha256: hashText(body),
  };
  await atStage("receipt_persistence", () => received(receipt));
  return receipt;
}
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
async function readBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const reader = response.body?.getReader(),
    chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    // Cancelling settles a pending read as done; the abort check after each
    // read keeps a cut-off body from being treated as complete.
    const cancel = () => void reader.cancel(signal?.reason).catch(() => {});
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      for (;;) {
        let part: ReadableStreamReadResult<Uint8Array>;
        try {
          part = await reader.read();
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
        signal?.throwIfAborted();
        if (part.done) break;
        length += part.value.length;
        if (length > maxBytes) {
          // Report at once; a cancellation that never settles cannot hold
          // the send open past its deadline.
          void reader.cancel().catch(() => {});
          insist(false, "provider_response_too_large", 503);
        }
        chunks.push(part.value);
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
}
export function providerJson(response: ProviderResponse) {
  insist(
    response.status >= 200 &&
      response.status < 300 &&
      /^(application\/json|text\/plain)(?:;|$)/i.test(response.contentType),
    "provider_unavailable",
    503,
  );
  insist(
    hashText(response.body) === response.bodySha256,
    "provider_receipt_hash_mismatch",
    503,
  );
  try {
    return object(JSON.parse(response.body));
  } catch {
    insist(false, "invalid_provider_response", 503);
  }
}
