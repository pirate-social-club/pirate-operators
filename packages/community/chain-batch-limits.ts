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

/** True only when the whole batch received a single rate-limit JSON-RPC error
 * instead of an array of per-call answers. */
export function isWholeBatchRateLimitError(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const error = (parsed as { error?: unknown }).error;
    if (!error || typeof error !== "object") return false;
    const { code, message } = error as { code?: unknown; message?: unknown };
    return (
      code === -32005 ||
      code === 429 ||
      /\brate\b|limit exceeded|too many requests/i.test(String(message ?? ""))
    );
  } catch {
    return false;
  }
}

/** Normalizes a whole-batch HTTP 200 rate-limit error into HTTP 429 inside a
 * retry wrapper while preserving an injected transport (such as rawFetch). */
export function batchLimitsAsStatus(
  send: typeof fetch = (input, init) => fetch(input, init),
): typeof fetch {
  return async (input, init) => {
    const response = await send(input, init);
    if (response.status !== 200 || !String(init?.body).startsWith("["))
      return response;
    const text = await readBoundedRpcText(response);
    if (isWholeBatchRateLimitError(text)) {
      return new Response(text, { status: 429 });
    }
    const type = response.headers.get("content-type");
    return new Response(text, {
      status: 200,
      statusText: response.statusText,
      headers: type ? { "content-type": type } : {},
    });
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
): PublicClient {
  const reads = readBatchingFetch(readRetryingFetch(batchLimitsAsStatus()));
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
