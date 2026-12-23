import { createPublicClient, http, type PublicClient } from "viem";

/**
 * JSON-RPC methods that only read chain state. Only these are retried; every
 * other method, including eth_sendRawTransaction, is sent exactly once, so a
 * lost submission response is always reconciled by its caller, never resent.
 */
export const RETRYABLE_READ_METHODS: ReadonlySet<string> = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getStorageAt",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
]);
/** Delays before the second and third attempt of a read. */
export const READ_RETRY_DELAYS_MS = [250, 1000] as const;

const methodsOf = (body: unknown): string[] | null => {
  try {
    const parsed = JSON.parse(String(body));
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    return calls.map((call) => String(call?.method));
  } catch {
    return null;
  }
};
const transient = (response: Response) =>
  response.status === 429 || response.status >= 500;

/**
 * A fetch that retries a read-only JSON-RPC request a bounded number of times
 * after a network failure or a transient HTTP status. Anything else, or an
 * aborted request, is passed through on the first attempt.
 */
export function readRetryingFetch(
  // Looked up per request, so a replaced global fetch is always honoured.
  send: typeof fetch = (input, init) => fetch(input, init),
  sleep: (ms: number, signal?: AbortSignal | null) => Promise<void> = (
    ms,
    signal,
  ) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", stop);
        resolve();
      }, ms);
      const stop = () => {
        clearTimeout(timer);
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", stop, { once: true });
    }),
): typeof fetch {
  return async (input, init) => {
    const methods = methodsOf(init?.body);
    const retryable =
      methods !== null &&
      methods.length > 0 &&
      methods.every((method) => RETRYABLE_READ_METHODS.has(method));
    if (!retryable) return send(input, init);
    for (let attempt = 0; ; attempt++) {
      const last = attempt === READ_RETRY_DELAYS_MS.length;
      try {
        const response = await send(input, init);
        if (last || !transient(response)) return response;
        // A discarded transient response must not hold its connection.
        await response.body?.cancel().catch(() => {});
      } catch (error) {
        if (last || init?.signal?.aborted) throw error;
      }
      await sleep(READ_RETRY_DELAYS_MS[attempt]!, init?.signal);
    }
  };
}

/** Log searches can take far longer than the rest, so they travel alone. */
const batchable = (method: string) =>
  RETRYABLE_READ_METHODS.has(method) && method !== "eth_getLogs";
/** Most calls one request carries, and the most bytes its answer may hold. */
const BATCH_CALLS = 20;
const BATCH_ANSWER_BYTES = 10 * 1024 * 1024;
/** Single requests open at once after the endpoint has refused a batch. */
const SINGLE_READS = 6;

interface BatchedRead {
  call: { id: unknown; method: string; params?: unknown };
  init: RequestInit | undefined;
  resolve(response: Response): void;
  reject(reason: unknown): void;
}
async function boundedText(response: Response) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const part = await reader?.read();
    if (!part || part.done) return text + decoder.decode();
    size += part.value.length;
    if (size > BATCH_ANSWER_BYTES) {
      await reader!.cancel().catch(() => {});
      throw new Error("rpc_batch_answer_too_large");
    }
    text += decoder.decode(part.value, { stream: true });
  }
}
/** Pairs answers with calls by id. Anything but exactly one complete answer for
 * every call refuses the whole batch, so no read can receive another's result. */
function pairedAnswers(text: string, count: number) {
  const answers: unknown = JSON.parse(text);
  const byId = new Map<unknown, Record<string, unknown>>();
  if (Array.isArray(answers))
    for (const answer of answers)
      if (answer && typeof answer === "object" && ("result" in answer) !== ("error" in answer))
        byId.set(answer.id, answer);
  if (!Array.isArray(answers) || answers.length !== count || byId.size !== count)
    throw new Error("rpc_batch_answer_incomplete");
  return Array.from({ length: count }, (_, id) => {
    const answer = byId.get(id);
    if (!answer) throw new Error("rpc_batch_answer_incomplete");
    return answer;
  });
}
/** The one error an endpoint may send in place of the whole list. */
function soleError(text: string) {
  try {
    const error: unknown = JSON.parse(text)?.error;
    if (error && typeof error === "object")
      return error as { code?: unknown; message?: unknown };
  } catch {
    /* Not JSON, so no JSON-RPC error either. */
  }
}
const rateLimited = ({ code, message }: { code?: unknown; message?: unknown }) =>
  code === -32005 ||
  code === 429 ||
  /\brate\b|limit exceeded|too many requests/i.test(String(message ?? ""));
/** Some nodes tell a rate limit with status 200. It becomes the status it means,
 * so a limited batch is retried the same way in either form. */
const limitsAsStatus: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (response.status !== 200 || !String(init?.body).startsWith("["))
    return response;
  const text = await boundedText(response), error = soleError(text);
  return error && rateLimited(error)
    ? new Response(text, { status: 429 })
    : new Response(text, { status: 200 });
};
/** Statuses that can refuse the form of a request. A timeout, a wrong path, a
 * refused login or an unpaid account says nothing about batches. */
const BATCH_REFUSALS = [400, 413, 415, 422];
/** The endpoint takes no batches: such a status for the request as a whole, or
 * one error that says so in place of the list. A rate limit is neither, since
 * single requests would only multiply it. */
function batchRefused(status: number, text: string) {
  const refusal = BATCH_REFUSALS.includes(status);
  if (status !== 200 && !refusal) return false;
  const error = soleError(text);
  if (!error) return refusal;
  if (rateLimited(error)) return false;
  return refusal || error.code === -32600 || error.code === -32601 ||
    /batch/i.test(String(error.message ?? ""));
}
async function sendSingly(
  send: typeof fetch,
  url: Parameters<typeof fetch>[0],
  reads: readonly BatchedRead[],
) {
  const next = reads.values();
  await Promise.all(Array.from({ length: SINGLE_READS }, async () => {
    for (const { init, resolve, reject } of next)
      // A caller may leave while its read waits for a free place.
      if (init?.signal?.aborted) reject(init.signal.reason);
      else await send(url, init).then(resolve, reject);
  }));
}
async function sendBatch(
  send: typeof fetch,
  url: Parameters<typeof fetch>[0],
  asked: readonly BatchedRead[],
  /** Remembered for this client only, so one refusal is not repeated. */
  endpoint: { refusesBatches: boolean },
) {
  // A caller that left while the group was filling is answered, never sent.
  const reads = asked.filter(({ init, reject }) => {
    if (!init?.signal?.aborted) return true;
    reject(init.signal.reason);
    return false;
  });
  if (reads.length === 0) return;
  if (reads.length === 1 || endpoint.refusesBatches)
    return sendSingly(send, url, reads);
  // Each caller keeps its own timeout. The request stops once nobody waits.
  const everyoneLeft = new AbortController();
  let waiting = reads.length;
  const leave = reads.map(({ init, reject }) => {
    const signal = init?.signal;
    const left = () => {
      reject(signal!.reason);
      if (--waiting === 0) everyoneLeft.abort(signal!.reason);
    };
    signal?.addEventListener("abort", left, { once: true });
    return () => signal?.removeEventListener("abort", left);
  });
  try {
    const response = await send(url, {
      ...reads[0]!.init,
      body: JSON.stringify(reads.map(({ call }, id) => ({ ...call, id }))),
      signal: everyoneLeft.signal,
    });
    const text = await boundedText(response);
    const { status, statusText } = response;
    if (batchRefused(status, text)) {
      endpoint.refusesBatches = true;
      await sendSingly(send, url, reads.filter(({ init }) => !init?.signal?.aborted));
      return;
    }
    if (!response.ok) {
      const type = response.headers.get("content-type");
      for (const { resolve } of reads)
        resolve(new Response(text, { status, statusText, headers: type ? { "content-type": type } : {} }));
      return;
    }
    const answers = pairedAnswers(text, reads.length);
    reads.forEach(({ call, resolve }, id) =>
      resolve(Response.json({ ...answers[id], id: call.id })));
  } catch (error) {
    for (const { reject } of reads) reject(error);
  } finally {
    for (const stop of leave) stop();
  }
}

/**
 * A fetch that sends JSON-RPC reads asked for at the same moment as one request.
 * viem's own batching pairs answers by position after sorting, so one missing
 * answer would hand a caller another call's result; this one pairs them by id.
 * Everything that is not a plain read passes straight through, alone.
 */
export function readBatchingFetch(send: typeof fetch): typeof fetch {
  const waiting = new Map<string, BatchedRead[]>();
  const endpoint = { refusesBatches: false };
  return (input, init) => {
    let call: BatchedRead["call"] | undefined;
    try {
      call = JSON.parse(String(init?.body));
    } catch {
      /* Not a JSON-RPC body. */
    }
    if (!call || Array.isArray(call) || !batchable(String(call.method)))
      return send(input, init);
    const url = String(input), read = call;
    return new Promise<Response>((resolve, reject) => {
      const open = waiting.get(url), group = open ?? [];
      group.push({ call: read, init, resolve, reject });
      const flush = () => {
        // A full group has already left; a later one keeps its own timer.
        if (waiting.get(url) !== group) return;
        waiting.delete(url);
        void sendBatch(send, input, group, endpoint);
      };
      if (!open) {
        waiting.set(url, group);
        setTimeout(flush, 0);
      }
      if (group.length === BATCH_CALLS) flush();
    });
  };
}

const BATCHING_CLIENT = "Batching MegaETH reads";
/** How many proofs a reader may start at once. Only a batching client gets more
 * than one: for any other, each read is a request of its own, and a long history
 * would reach the endpoint as a burst. The name survives a wrapped client. */
export const proofsAtOnce = (client: { name?: string }, batched: number) =>
  client.name === BATCHING_CLIENT ? batched : 1;

/**
 * The selected application endpoint. Reads are retried a bounded number of times;
 * a transaction submission is never retried. Callers still verify chain 6343.
 */
export function megaethReadClient(
  observe?: (method: string, ms: number) => void,
  rpcUrl = "https://carrot.megaeth.com/rpc",
  /** Send reads that are asked for together as one request. */
  batchReads = false,
): PublicClient {
  const reads = batchReads
    ? readBatchingFetch(readRetryingFetch(limitsAsStatus))
    : readRetryingFetch();
  return createPublicClient({
    ...(batchReads ? { name: BATCHING_CLIENT } : {}),
    transport: http(rpcUrl, {
      // viem's own retry would also resend submissions; it stays disabled.
      retryCount: 0,
      timeout: 15000,
      fetchOptions: { redirect: "manual" },
      fetchFn: observe
        ? async (input, init) => {
            const method = JSON.parse(String(init?.body)).method as string;
            const started = performance.now();
            try {
              return await reads(input, init);
            } finally {
              observe(method, performance.now() - started);
            }
          }
        : reads,
    }),
  });
}
