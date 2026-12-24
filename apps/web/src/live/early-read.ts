/** The reads that left before the application was there. */
export type EarlyReads = Map<
  string,
  { readonly answer: Promise<Response>; readonly stop: AbortController; readonly at: number }
>;
const page = globalThis as { pirateEarlyReads?: EarlyReads };
const OWNER = "/api/profile/owner";
type Named = { csrf?: unknown; authorId?: unknown } | null;
/** The session that the early answer about it names, once the page has taken it. */
let named: Promise<Named> | undefined;

/** Ends every early answer that nobody has taken: somebody is about to sign in,
 * or nobody is signed in any more, and the answers were given to who was. */
export function forgetEarlyReads() {
  named = undefined;
  for (const early of page.pirateEarlyReads?.values() ?? []) early.stop.abort();
  page.pirateEarlyReads?.clear();
}

/** The answer already on its way for this address: once, and only soon after
 * the page began. Every later read, and every retry, asks the server again. */
export function earlyRead(path: string, signal?: AbortSignal | null): Promise<Response> | undefined {
  const reads: EarlyReads = (page.pirateEarlyReads ??= new Map()),
    early = reads.get(path);
  if (!early) return undefined;
  reads.delete(path);
  if (signal?.aborted || performance.now() - early.at > 30_000) {
    early.stop.abort();
    return undefined;
  }
  signal?.addEventListener("abort", () => early.stop.abort(signal.reason), { once: true });
  if (path === "/api/session")
    named = early.answer
      .then(async (response) => (response.ok ? ((await response.clone().json()) as Named) : null))
      .catch(() => null);
  return early.answer;
}

/** Asks for the profile's owner as `fetch` does. A dance page has asked for it
 * beside the session, so that answer counts only for exactly the session that
 * was named beside it, and only if it is this member's. Anything else, also a
 * refusal, says nothing about the member who is here now. */
export const ownerTransport =
  (current: () => { readonly csrf: string; readonly authorId: string } | null): typeof fetch =>
  async (input, init) => {
    if (input === OWNER && (init?.method ?? "GET") === "GET") {
      const member = current(), beside = await named;
      if (member && beside?.csrf === member.csrf && beside.authorId === member.authorId) {
        const answer = await earlyRead(OWNER, init?.signal)?.catch(() => undefined);
        const owner = answer?.ok
          ? ((await answer.clone().json().catch(() => null)) as { profile?: { authorId?: unknown } } | null)
          : null;
        if (owner?.profile?.authorId === member.authorId) return answer!;
      }
    }
    return fetch(input, init);
  };
