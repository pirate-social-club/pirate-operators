/** The reads that left before the application was there. */
export type EarlyReads = Map<
  string,
  { readonly answer: Promise<Response>; readonly stop: AbortController; readonly at: number }
>;
const page = globalThis as { pirateEarlyReads?: EarlyReads };

/** The answer already on its way for this address: once, and only soon after
 * the page began. Every later read, and every retry, asks the server again. */
export function earlyRead(path: string, signal?: AbortSignal | null): Promise<Response> | undefined {
  const reads = (page.pirateEarlyReads ??= new Map()),
    early = reads.get(path);
  if (!early) return undefined;
  reads.delete(path);
  if (signal?.aborted || performance.now() - early.at > 30_000) {
    early.stop.abort();
    return undefined;
  }
  signal?.addEventListener("abort", () => early.stop.abort(signal.reason), { once: true });
  return early.answer;
}

/** The profile's owner, which a dance page asked for at once. */
export const ownerTransport: typeof fetch = (input, init) =>
  (input === "/api/profile/owner" && (init?.method ?? "GET") === "GET"
    ? earlyRead(input, init?.signal)
    : undefined) ?? fetch(input, init);
