/** The reads that left before the application was there. */
export type EarlyReads = Map<
  string,
  {
    readonly answer: Promise<Response>;
    readonly stop: AbortController;
    readonly at: number;
    /** Not sent yet: it waits for the community's settings. */
    waits?: boolean;
  }
>;
/** One Home video started by early-reads once settings and feed agree, ready to
 * be adopted by FeedVideoPlayer without firing a second range request. */
export interface EarlyVideo {
  readonly url: string;
  readonly video: HTMLVideoElement;
  /** Timestamp of the opening early JSON reads (shared 30 s deadline). */
  readonly at: number;
  /** Stops and discards an unclaimed early video. */
  readonly cancel: () => void;
  /** Disarms the unclaimed auto-cleanup timer/listeners upon adoption. */
  readonly disarm: () => void;
}
interface EarlyGlobals {
  pirateEarlyReads?: EarlyReads;
  pirateEarlyVideo?: EarlyVideo;
  pirateEarlyCancelled?: boolean;
  pirateEarlyVideoClaimed?: boolean;
}
const page = globalThis as EarlyGlobals;
const OWNER = "/api/profile/owner";
type Named = { csrf?: unknown; authorId?: unknown; mossAddress?: unknown } | null;
/** The session that the early answer about it names, once the page has taken it. */
let named: Promise<Named> | undefined;

/** Stops and discards any unclaimed early Home video element and prevents a
 * later early-reads continuation from starting one. */
export function disposeEarlyVideo() {
  page.pirateEarlyCancelled = true;
  const early = page.pirateEarlyVideo;
  page.pirateEarlyVideo = undefined;
  early?.cancel();
}

/** Claims a pre-warmed early Home video element for `url`, at most once and
 * only while fresh. Always marks the early video slot claimed so a later
 * early-reads continuation cannot start a duplicate playback request. */
export function claimEarlyVideo(url: string): HTMLVideoElement | undefined {
  page.pirateEarlyVideoClaimed = true;
  const early = page.pirateEarlyVideo;
  page.pirateEarlyVideo = undefined;
  if (!early) return undefined;
  if (performance.now() - early.at >= 30_000 || early.url !== url) {
    early.cancel();
    return undefined;
  }
  early.disarm();
  return early.video;
}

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

/** What the wallet page asked for beside the session. Undefined where nothing
 * was, so a caller asks at once. The answer is undefined unless it is a good one,
 * the session named beside it is the page's own, and `belongs` finds it to be
 * that member's: then the server is asked, with the session named. */
export function earlyMemberAnswer<T>(
  path: string,
  csrf: string,
  belongs: (answer: T, member: NonNullable<Named>) => boolean,
  signal?: AbortSignal | null,
): Promise<T | undefined> | undefined {
  const early = page.pirateEarlyReads?.get(path);
  if (!early) return undefined;
  // The page knows from the full answer what this one still waits to hear, and
  // the settings may never come: it is not sent any more, and the page asks.
  if (early.waits) {
    page.pirateEarlyReads!.delete(path);
    early.stop.abort();
    return undefined;
  }
  return (async () => {
    const beside = await named;
    if (!beside || beside.csrf !== csrf) return undefined;
    const answer = await earlyRead(path, signal)?.catch(() => undefined);
    const value = answer?.ok ? ((await answer.json().catch(() => null)) as T | null) : null;
    return value && typeof value === "object" && belongs(value, beside) ? value : undefined;
  })();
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
