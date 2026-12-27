import { createPublicClient, http, type PublicClient } from "viem";
import { readBatchingFetch, readRetryingFetch } from "./chain.ts";

/** Matches BATCH_ANSWER_BYTES in packages/community/chain.ts. */
export const BATCH_ANSWER_BYTES = 10 * 1024 * 1024;

/** Reads a JSON-RPC HTTP body with a hard 10 MiB cap before buffering. */
export async function readBoundedRpcText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "", size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      size += part.value.length;
      if (size > BATCH_ANSWER_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("rpc_batch_answer_too_large");
      }
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** Statuses that can refuse a batch request as a whole (matches chain.ts). */
const BATCH_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 413, 415, 422]);
const BATCH_REFUSAL_RE =
  /\bbatch(?:es|ing)?\b.*(?:limit|size|large|max|exceed|too many|disabl|support|allow|enable|invalid|not permitted)|\b(?:too many|max(?:imum)?|exceed(?:s|ed)?|invalid|unsupported|disabled)\b.*\bbatch(?:es|ing)?\b|\b(?:\d+|only\s+\d+|up\s+to\s+\d+|at\s+most\s+\d+)\s+(?:requests?|calls?|items?|rpc\s+calls?)\s+(?:per|in(?:\s+a)?)\s+batch\b|\bper\s+batch\b/i;
const EXPLICIT_RATE_RE =
  /\brate\b|throttl|quota|compute units|\bcu\/s\b|\brps\b|\bqps\b|\bper\s+(?:sec(?:ond)?|min(?:ute)?|hour|day)\b|\b(?:second|minute|hour|day)\s+limit\b|\bdaily\s+limit\b/i;
const GENERIC_LIMIT_RE = /limit exceeded|too many requests/i;

function batchCallCount(body: unknown): number {
  if (typeof body !== "string" || !body.startsWith("[")) return 0;
  try {
    const parsed: unknown = JSON.parse(body);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

/** Extracts an unambiguous whole-batch JSON-RPC error returned in place of a
 * multi-call batch: a bare object `{ error }` or a 1-element list `[{ error }]`
 * that either has no/null call ID or carries explicit batch-refusal/throttle
 * wording. Malformed result+error objects and ordinary addressed item errors
 * return undefined so strict pairing rejects them without disabling batching. */
function wholeBatchError(
  text: string,
  batchSize = 2,
): { code?: unknown; message?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const wrapped = Array.isArray(parsed);
    const item = wrapped
      ? (batchSize > 1 && parsed.length === 1 ? parsed[0] : undefined)
      : parsed;
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as { id?: unknown; result?: unknown; error?: unknown };
    if ("result" in record) return undefined;
    const error = record.error;
    if (!error || typeof error !== "object") return undefined;
    const err = error as { code?: unknown; message?: unknown };
    if (wrapped && record.id !== undefined && record.id !== null) {
      const message = String(err.message ?? "");
      const explicitGroup =
        BATCH_REFUSAL_RE.test(message) ||
        EXPLICIT_RATE_RE.test(message) ||
        err.code === -32005 ||
        err.code === 429;
      if (!explicitGroup) return undefined;
    }
    return err;
  } catch {
    /* Not JSON, so no JSON-RPC error either. */
  }
  return undefined;
}

function isBatchRefusalObject(error: { code?: unknown; message?: unknown }): boolean {
  if (error.code === 429) return false;
  const message = String(error.message ?? "");
  if (EXPLICIT_RATE_RE.test(message)) return false;
  if (BATCH_REFUSAL_RE.test(message)) return true;
  if (error.code === -32600) return true;
  return error.code === -32601;
}

/** True only when the whole batch received a single rate-limit JSON-RPC error
 * (bare object or unambiguous 1-element list) rather than a batch-size/form
 * refusal. */
export function isWholeBatchRateLimitError(text: string, batchSize = 2): boolean {
  const error = wholeBatchError(text, batchSize);
  if (!error || isBatchRefusalObject(error)) return false;
  const message = String(error.message ?? "");
  return (
    error.code === -32005 ||
    error.code === 429 ||
    EXPLICIT_RATE_RE.test(message) ||
    GENERIC_LIMIT_RE.test(message)
  );
}

/** True when a whole-batch response refuses batching or the batch's size
 * (bare object or unambiguous 1-element list for a multi-call batch). */
export function isWholeBatchRefusalError(text: string, batchSize = 2): boolean {
  const error = wholeBatchError(text, batchSize);
  return Boolean(error && isBatchRefusalObject(error));
}

/** True when a bare object carries both `result` and `error` (malformed JSON-RPC
 * response that must fail strict pairing without triggering batch fallback). */
function isMalformedBareError(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "result" in parsed &&
      "error" in parsed
    );
  } catch {
    return false;
  }
}

/** Extracts a well-formed, ID-less/null-ID singleton list `[{ error }]` so any
 * unclassified group error wrapped in a 1-element array follows the exact same
 * bare-object path in chain.ts (e.g. "Only 10 requests per batch" falls back,
 * while -32603 internal error rejects without disabling batching). */
function unwrapGroupSingletonError(
  text: string,
  batchSize: number,
): Record<string, unknown> | undefined {
  if (batchSize <= 1) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.length !== 1) return undefined;
    const item = parsed[0];
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    if ("result" in record) return undefined;
    if (!record.error || typeof record.error !== "object") return undefined;
    if (record.id !== undefined && record.id !== null) return undefined;
    return record;
  } catch {
    return undefined;
  }
}

/** Enforces the 10 MiB cap on batch replies and normalizes whole-batch HTTP 200
 * throttling to 429 (for retry), non-200 whole-batch throttling to a bare
 * rate-limit error (so chain.ts fails the batch without splitting or disabling
 * batching), batch-size/form refusals (including 1-element list refusals) to a
 * plain refusal status for immediate single-read fallback, and unclassified
 * group singleton errors to their bare-object equivalent. */
export async function normalizeBatchRpcResponse(
  response: Response,
  init?: RequestInit,
): Promise<Response> {
  const batchSize = batchCallCount(init?.body);
  if (batchSize <= 1) return response;
  if (response.status !== 200 && !BATCH_REFUSAL_STATUSES.has(response.status))
    return response;
  const text = await readBoundedRpcText(response);
  if (response.status === 200 && isMalformedBareError(text)) {
    return new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (isWholeBatchRateLimitError(text, batchSize)) {
    if (response.status === 200) return new Response(text, { status: 429 });
    const error = wholeBatchError(text, batchSize);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32005, message: String(error?.message ?? "rate limited") },
      }),
      { status: response.status, headers: { "content-type": "application/json" } },
    );
  }
  if (isWholeBatchRefusalError(text, batchSize)) {
    return new Response("batch refused", {
      status: response.status === 200 ? 400 : response.status,
    });
  }
  const unwrapped = unwrapGroupSingletonError(text, batchSize);
  if (unwrapped) {
    return new Response(JSON.stringify(unwrapped), {
      status: response.status,
      statusText: response.statusText,
      headers: { "content-type": "application/json" },
    });
  }
  const type = response.headers.get("content-type");
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers: type ? { "content-type": type } : {},
  });
}

/** Normalizes whole-batch rate-limit and batch-size refusal responses inside a
 * retry wrapper while preserving an injected transport (such as rawFetch). */
export function batchLimitsAsStatus(
  send: typeof fetch = (input, init) => fetch(input, init),
): typeof fetch {
  return async (input, init) => {
    const response = await send(input, init);
    return normalizeBatchRpcResponse(response, init);
  };
}

/**
 * Batches concurrent read-only JSON-RPC calls over an HTTP client with
 * read-only retries and whole-batch rate-limit normalization, without setting
 * the batching client name so proofsAtOnce() stays at 1.
 */
export function batchedReadClient(
  observe?: (method: string, ms: number) => void,
  rpcUrl = "https://carrot.megaeth.com/rpc",
  send?: typeof fetch,
): PublicClient {
  const reads = readBatchingFetch(readRetryingFetch(batchLimitsAsStatus(send)));
  return createPublicClient({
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
