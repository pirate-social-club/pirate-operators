import { createEffect, createMemo, createSignal, flush, onCleanup } from "solid-js";
import { pendingCommentSlot, type PendingComment } from "./pending-comment.ts";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { namedChatLease, publicService } from "../live/member-service.ts";
import { recheckSessionOn401 } from "../live/session-recheck.ts";
import {
  CommentWait, DiscussionSessionExpired, ScanEnded, isCommentVote, isReceiptCommand, isRemoval, isReplyCommand, readReceipt, readReplyReceipt,
  readSongVote, readThread, sendCommand,
  type Acknowledgement, type Action, type Command, type ReceiptCommand, type ReplyCommand, type SongVote, type Thread, type Vote,
} from "./song-discussion-client.ts";
import { songPageText } from "./song-page-locale.ts";

type Readback = "saved" | "refused" | { commentId: string; recovered: boolean };

interface Drafts {
  target: string | null;
  text: Map<string | null, string>;
  uncertain?: Command[];
  /** The last comment refused for frequency. Sending the same words again keeps
   * its identity, so a scan the server still holds counts for it. */
  tooFast?: { command: Extract<Command, { kind: "comment" }>; until: number };
  readback?: Readback;
  pages?: number;
  removed?: Set<string>;
}
// Survives route changes only in this tab. No session credentials go into drafts.
const drafts = new Map<string, Drafts>();
const namedLeases = new WeakMap<AbortSignal, number>();
let nextNamedLease = 0;
function raceAbort(promise: Promise<void>, signal: AbortSignal, limitMs: number) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, limitMs);
    signal.addEventListener("abort", done, { once: true });
    void promise.finally(done);
  });
}
const actionLimit = 120_000;
/** Answer limit for post-success read-back and retry preparation. */
const readLimit = 35_000;
const recheckLimit = 10_000;
/** The server gives a scan fifteen minutes. The client ends and offers Try again at the same limit. */
const scanLimit = 900_000;
type Intent = { kind: "compose"; parentId: string | null } | Omit<Extract<Action, { kind: "vote" }>, "version">;
const storageFailure = "Couldn’t save the request in this tab. This attempt wasn’t sent.";
const savedNotice = "Change saved.";
const recoveredNotice = "Original request received.";
const refused = "Couldn’t save this change.";
const unavailable = "Couldn’t load comments. Please try again.";

export function createSongDiscussion(props: CommunityPagesProps, post: () => string | undefined) {
  const [data, setData] = createSignal<Thread | SongVote>();
  const [votesUnavailable, setVotesUnavailable] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [feedback, setFeedback] = createSignal({ message: "", offPageId: "" });
  const notice = () => feedback().message;
  const setNotice = (message: string, offPageId = "") => setFeedback({ message, offPageId });
  const [draft, setDraft] = createSignal<Drafts>({ target: null, text: new Map() });
  let input: HTMLInputElement | undefined;
  type ScanEnd = (outcome: "done" | "ended" | "deadline" | "session" | "aborted", endedNotice?: string) => void;
  type Scope = {
    key: string; stop: AbortController; readStop?: AbortController; pages: number; pending?: boolean;
    attempting?: boolean; scanEnd?: ScanEnd; inScan?: boolean; readingBack?: boolean;
    hidden?: boolean; restoreScanRead?: boolean;
    approved?: { command: Command; until: number };
  };
  let current: Scope | undefined;
  // On .eth, bind scan and discussion identity to the login lease signal, never to rotated markers.
  const markerLeases = new Map<string, AbortSignal>();
  const sessionIdentity = (csrf?: string) => {
    if (!csrf) return csrf;
    let signal = namedChatLease(csrf)?.signal;
    if (signal) markerLeases.set(csrf, signal);
    else {
      const prior = markerLeases.get(csrf);
      if (prior && !prior.aborted) signal = prior;
      else if (prior) markerLeases.delete(csrf);
    }
    if (!signal) return csrf;
    let id = namedLeases.get(signal);
    if (id === undefined) namedLeases.set(signal, id = ++nextNamedLease);
    return `named:${id}`;
  };
  const ensureNamedMarker = async (signal: AbortSignal) => {
    const csrf = props.session?.csrf;
    if (!csrf) return false;
    if (!publicService || !globalThis.window?.pirateAddressGuard) return true;
    if (namedChatLease(csrf)) return true;
    await raceAbort(recheckSessionOn401(), signal, recheckLimit);
    return !signal.aborted && !!props.session?.csrf && !!namedChatLease(props.session.csrf);
  };
  const song = () => JSON.stringify([props.communityId, post()]);
  const identity = createMemo(() => JSON.stringify([
    song(), props.session?.authorId, sessionIdentity(props.session?.csrf),
    props.session?.communityId, props.session?.blocked, props.settling, props.sessionPending,
    !!props.integrations?.verifySongEngagement,
  ]));
  const draftKey = () => JSON.stringify([song(), props.session?.authorId]);
  const songVote = (): Thread | SongVote | undefined => {
    const response = data();
    return current?.key === identity() ? response : undefined;
  };
  const thread = (): Thread | undefined => {
    const page = songVote();
    return page && "comments" in page ? page : undefined;
  };
  const votesHeld = () => current?.key === identity() && votesUnavailable();
  const access = () => songVote()?.viewer?.access;
  const eligible = () => !!props.session?.csrf && !props.session.blocked && !props.sessionPending && !props.settling &&
    (!props.session.communityId || props.session.communityId === props.communityId);
  const verified = () => access() === "verified" && eligible();
  const canJoin = () => props.session
    ? eligible() && access() === "verify" && !!props.integrations?.verifySongEngagement
    : songVote()?.participation === true && notice() !== unavailable && props.canSignIn && !!props.signInForSong;
  const canDraft = () => !!thread() && (verified() || (!!props.session && canJoin()));
  type Row = Thread["comments"][number];
  // Only locally issued cursors and the current viewer can vouch for cached rows.
  const positions = new WeakMap<Row, { cursor?: string; depth: number; snapshot?: boolean; suffix?: boolean }>();
  const moderation = (row: Row, page = thread()) =>
    row.moderation === "remove" && !page?.canRemoveOthers ? null : row.moderation;
  const parent = (id: string | null, page = thread()) =>
    page?.comments.find(row => row.id === id && row.parentId === null);
  const permitted = (next: Command, page = thread()) => {
    if (next.kind === "vote" && next.commentId === null) return songVote()?.voteVersion === next.version;
    if (!page) return false;
    if (next.kind === "vote")
      return page.comments.find(item => item.id === next.commentId)?.voteVersion === next.version;
    if (next.kind === "comment") return next.parentId === null || !!parent(next.parentId, page);
    return eligible() && page?.viewer?.access === "verified" &&
      page.comments.some(row => row.id === next.commentId && moderation(row, page) === next.kind);
  };
  const pendingComment = () => draft().uncertain?.find(item =>
    item.kind === "comment" && item.parentId === draft().target);
  const without = (command: Command) => draft().uncertain?.filter(item => item !== command);
  const locked = () => busy() || props.sessionPending || props.settling ||
    !!props.session?.blocked || (!verified() && !canJoin());
  const target = () => parent(draft().target);
  const replying = () => draft().target !== null;
  const missingParent = () => replying() && !target();
  const inputLocked = () => locked() || !!pendingComment();
  const text = () => draft().text.get(draft().target) ?? "";
  const body = () => text().trim();
  const tooLong = () => Array.from(body()).length > 1000;
  const save = (value: Drafts, removedId?: string) => {
    // Keep the draft and commands, but never search for a confirmed deletion via a reply or vote.
    if (removedId && (value.target === removedId || value.uncertain?.some(item =>
      (item.kind === "comment" ? item.parentId : item.commentId) === removedId)))
      value.removed = new Set(value.removed).add(removedId);
    // Reopen enough pages to restore a reply on Back, including its parent.
    value.pages = value.target ? current?.pages : undefined;
    if (value.text.size || value.uncertain?.length || value.readback || value.target) drafts.set(draftKey(), value);
    else drafts.delete(draftKey());
    setDraft(value);
  };
  const edit = (value: string) => {
    if (!canDraft() || inputLocked()) return;
    const next = new Map(draft().text);
    if (value) next.set(draft().target, value);
    else next.delete(draft().target);
    save({ ...draft(), text: next });
  };
  const focus = () => {
    const scope = current;
    requestAnimationFrame(() => { if (scope && active(scope)) input?.focus(); });
  };

  type Join = { song: string; author?: string; csrf?: string; intent: Intent; pages: number; until: number; interrupted?: boolean };
  let joining: Join | undefined;
  const [confirmed, setConfirmed] = createSignal<string>();
  const active = (scope: Scope) => scope === current && scope.key === identity() && !scope.stop.signal.aborted;
  // Solid batches signal writes. A second submit in the same turn must see
  // the lock before it can allocate a command or enter the owner's finally.
  const busy = () => loading() || !!current?.pending;
  const setBusy = (scope: Scope, value: boolean) => {
    if (!active(scope)) return;
    scope.pending = value;
    setLoading(value);
  };
  // A tap owns its waits, never the song or the shared address check.
  // Release busy even when an import, digest or session recheck cannot abort.
  function begin(scope: Scope, until: number, guest?: Join) {
    // Any earlier post-scan or idle refresh must never overwrite a new attempt or scan.
    scope.readStop?.abort();
    scope.readStop = undefined;
    scope.attempting = true;
    setBusy(scope, true);
    const stop = new AbortController();
    const { signal } = stop;
    const verify = props.integrations?.verifySongEngagement;
    const finish = (reason?: unknown) => {
      if (signal.aborted) return;
      clearTimeout(timer);
      scope.stop.signal.removeEventListener("abort", onScopeAbort);
      stop.abort(reason);
      scope.attempting = false;
      scope.inScan = false;
      scope.readingBack = false;
      setBusy(scope, false);
    };
    const onScopeAbort = () => {
      if (scope.scanEnd) scope.scanEnd("aborted");
      else finish("aborted");
    };
    const expire = () => {
      if (signal.aborted) return;
      if (scope.scanEnd) {
        scope.scanEnd("deadline", active(scope) && !draft().uncertain?.length && !feedback().offPageId
          ? "This action expired. Please try again." : undefined);
        return;
      }
      if (active(scope)) {
        scope.approved = undefined;
        if (scope.readingBack) {
          scope.readingBack = false;
          setData(undefined);
          setVotesUnavailable(false);
          if (!draft().uncertain?.length && !feedback().offPageId)
            setNotice("This action expired. Please try again.");
          else setNotice(readFailure());
          finish("deadline");
          return;
        }
        // A vote expires outright. Keep a composer scoped to this sign-in
        // so a fresh read can still find its parent without authorizing a send.
        if (guest?.intent.kind === "vote" && joining === guest) {
          joining = undefined;
          setConfirmed(undefined);
        }
        if (guest || draft().readback || !songVote()) setNotice(readFailure());
        else if (!draft().uncertain?.length && !feedback().offPageId)
          setNotice("This action expired. Please try again.");
      }
      finish("deadline");
    };
    // A held refresh drops the thread before the vote-only read. Back
    // may restore this exact view without a session change or another GET.
    const cancel = () => {
      if (scope.scanEnd) {
        scope.scanEnd("aborted");
        return;
      }
      if (scope.readingBack) {
        scope.readingBack = false;
        setData(undefined);
        setVotesUnavailable(false);
        expire();
        return;
      }
      if (guest || !songVote() || draft().readback) expire();
      else finish("aborted");
    };
    const hideAttempt = () => {
      // Switching to the verifier app can fire pagehide on mobile browsers; keep an active scan alive,
      // but end pre-scan preparation on Back/pagehide through the same endScan.
      if (!scope.inScan) cancel();
    };
    const current = () => {
      if (signal.aborted || !active(scope)) return false;
      if (Date.now() >= until) expire();
      else if (verify !== props.integrations?.verifySongEngagement) cancel();
      return !signal.aborted;
    };
    let pageLimit: number | undefined;
    let timer = setTimeout(expire, Math.max(0, until - Date.now()));
    /** From now on. A scan takes longer than a tap may otherwise wait. */
    const allow = (ms: number, perPage = false) => {
      if (signal.aborted) return;
      pageLimit = perPage ? ms : undefined;
      until = Date.now() + ms;
      clearTimeout(timer);
      timer = setTimeout(expire, ms);
    };
    const extendPage = () => {
      if (pageLimit !== undefined) allow(pageLimit, true);
    };
    scope.stop.signal.addEventListener("abort", onScopeAbort, { once: true });
    window.addEventListener("pageshow", current, { signal });
    document.addEventListener("visibilitychange", current, { signal });
    window.addEventListener("pagehide", hideAttempt, { signal });
    window.addEventListener("pirate-address-lost", cancel, { signal });
    return { scope, current, signal, finish, allow, extendPage };
  }
  type Attempt = ReturnType<typeof begin>;
  // A missing optional route is quiet until a writer needs readback. Never
  // include draft text or offer a write on the strength of an old viewer.
  const readFailure = (optional = false) => {
    if (joining) joining.interrupted = true;
    const receipt = draft().readback;
    if (receipt) return (receipt === "refused" ? refused
      : typeof receipt === "object" && receipt.recovered ? recoveredNotice : savedNotice) + " " + unavailable;
    if (draft().uncertain?.length) return "Couldn’t confirm your change. " + unavailable;
    return optional && !joining ? "" : unavailable;
  };
  const suspend = () => {
    // A failed recheck can keep the old session. Only a new thread can grant access.
    joining = undefined;
    setData(undefined);
    setVotesUnavailable(false);
    setNotice(readFailure());
    return recheckSessionOn401();
  };
  type LoadMode = "more" | "retry" | "restart";
  // Rows before this page are snapshots. Keep rows past its end separately so the
  // next More can insert fresh rows *before* that suffix, even after a formerly final page.
  const replacePage = (loaded: Thread, page: Thread, depth: number): Thread => {
    const old = loaded.comments;
    const split = old.findIndex(row => {
      const position = positions.get(row)!;
      return position.suffix || position.depth >= depth;
    });
    const start = split < 0 ? old.length : split;
    const boundary = page.comments.findIndex(row => row.id === loaded.nextCursor);
    // Stop at the previous More button only if this read actually reached it.
    const keep = !!page.nextCursor && boundary >= 0 && !old.some(row => positions.get(row)?.suffix);
    const fresh = keep ? page.comments.slice(0, boundary + 1) : page.comments;
    const rows = new Map(old.slice(0, start).map(row => [row.id, row]));
    const ids = new Set(fresh.map(row => row.id));
    for (const row of rows.values()) {
      positions.set(row, { ...positions.get(row)!, snapshot: true });
      if (ids.has(row.id)) rows.delete(row.id);
    }
    for (const row of fresh) rows.set(row.id, row);
    if (page.nextCursor) {
      // The last overlap also discards vanished rows within the refreshed range.
      let tail = old.length;
      while (tail > start && !ids.has(old[tail - 1]!.id)) tail--;
      for (const row of old.slice(tail)) {
        if (rows.has(row.id)) continue;
        positions.set(row, { ...positions.get(row)!, snapshot: true, suffix: true });
        rows.set(row.id, row);
      }
    }
    return { ...page, comments: [...rows.values()], nextCursor: keep ? loaded.nextCursor : page.nextCursor };
  };
  let receiptIndex = 0;
  type ReadMode = LoadMode | "initial" | "refresh" | ReceiptCommand | { recheck: string };
  const read = async (
    scope: Scope, mode: ReadMode = "refresh", cleanupFailed = false, attempt?: Attempt,
    endedNotice?: string,
  ): Promise<Thread | SongVote | undefined> => {
    const more = mode === "more";
    let idleStop: AbortController | undefined;
    let abortIdle: (() => void) | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdleTimer = () => {
      if (attempt) {
        attempt.extendPage();
        return;
      }
      if (!idleStop) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (scope.readStop !== idleStop) return;
        scope.readStop = undefined;
        idleStop!.abort();
        if (active(scope)) {
          if (!more) {
            setData(undefined);
            setVotesUnavailable(false);
          }
          if (!scope.attempting) setBusy(scope, false);
          setNotice(more ? unavailable : readFailure());
        }
      }, readLimit);
    };
    if (!attempt) {
      idleStop = new AbortController();
      abortIdle = () => idleStop!.abort();
      if (scope.stop.signal.aborted) idleStop.abort();
      else scope.stop.signal.addEventListener("abort", abortIdle, { once: true });
      scope.readStop?.abort();
      scope.readStop = idleStop;
      armIdleTimer();
    }
    const request = attempt ?? idleStop!;
    const valid = attempt?.current ?? (() => active(scope) && !idleStop!.signal.aborted && !scope.attempting && !scope.scanEnd);
    if (!valid()) {
      clearTimeout(idleTimer);
      if (idleStop) {
        scope.stop.signal.removeEventListener("abort", abortIdle!);
        if (scope.readStop === idleStop) scope.readStop = undefined;
      }
      return;
    }
    scope.approved = undefined;
    const author = props.session?.authorId;
    const id = post()!;
    let result = more ? thread() : undefined;
    let voteOnly: SongVote | undefined;
    try {
      const intent = joining?.intent;
      const stored = drafts.get(draftKey());
      const pending = stored?.uncertain ?? [];
      // Check the failed request first. Rotate on Retry so a miss cannot starve older requests.
      const receiptable = pending.filter(isReceiptCommand);
      const retryReceipts: (ReceiptCommand | ReplyCommand)[] = !intent && mode === "retry"
        ? pending.filter((item): item is ReceiptCommand | ReplyCommand => isReceiptCommand(item) || isReplyCommand(item))
        : !intent && mode === "initial" ? receiptable : [];
      const checked: ReceiptCommand | ReplyCommand | undefined = typeof mode === "object" && "kind" in mode ? mode :
        retryReceipts.length ? retryReceipts[receiptIndex++ % retryReceipts.length] : undefined;
      const removal = checked && isRemoval(checked) ? checked : undefined;
      const voteCheck = checked && isCommentVote(checked) ? checked : undefined;
      const replyCheck = checked && isReplyCommand(checked) ? checked : undefined;
      const receiptStatus = removal && eligible() && removal.authorId === author && removal.communityId === props.communityId &&
        await readReceipt(id, removal, request);
      if (!valid()) return;
      if (removal) armIdleTimer();
      const skip = new Set(stored?.removed);
      for (const item of receiptable) skip.add(item.commentId);
      const votes = pending.filter(item => item.kind === "vote");
      const wanted = [intent?.kind === "vote" ? intent.commentId : intent?.parentId, stored?.target,
        ...pending.map(item => item.kind === "comment" ? item.parentId : item.commentId)];
      const superseded = new Set<Command>();
      // Only fresh scores can retire uncertain votes. A held page says
      // nothing about votes on comments, even if we saw them earlier.
      const checkVotes = (page: Thread | SongVote) => {
        for (const vote of votes) {
          if (page.viewer?.authorId !== vote.authorId || page.communityId !== vote.communityId) continue;
          const target = vote.commentId === null ? page :
            "comments" in page && page.comments.find(row => row.id === vote.commentId);
          if (target && target.voteVersion !== vote.version) superseded.add(vote);
        }
      };
      const readHeld = async () => {
        // Drop all pages before waiting for a separate, cursor-free vote read.
        setData(undefined);
        setVotesUnavailable(false);
        result = undefined;
        scope.pages = 1;
        if (props.session?.communityId && props.session.communityId !== props.communityId)
          throw new DiscussionSessionExpired();
        const vote = await readSongVote(props.communityId, id, author, request);
        if (!valid()) return false;
        armIdleTimer();
        if (vote === "held") {
          if (joining) joining.interrupted = true;
          const saved = draft();
          const receipt = saved.readback;
          if (receipt) save({ ...saved, readback: undefined });
          setVotesUnavailable(true);
          const warning = cleanupFailed ? " Couldn’t clear the request in this tab." : "";
          const confirmed = typeof receipt === "object" && receipt.recovered ? recoveredNotice : savedNotice;
          if (receipt === "refused") setNotice(refused + warning);
          else if (receipt) setNotice(confirmed + warning);
          else setNotice(warning.trim());
          return false;
        }
        voteOnly = vote;
        superseded.clear();
        checkVotes(voteOnly);
        return true;
      };
      const recheck = typeof mode === "object" && "recheck" in mode ? mode.recheck : undefined;
      const recovery = !!removal || !!voteCheck || !!recheck || (!intent && (mode === "retry" || mode === "initial") &&
        wanted.some(id => id && stored?.removed?.has(id)));
      const loaded = verified() && (recovery || more) ? thread() : undefined;
      const selected = loaded?.comments.find(row => row.id === (recheck ?? (removal ?? voteCheck)?.commentId));
      const position = selected && positions.get(selected);
      // Never skip an earlier unresolved gap to check a row in the old suffix.
      const advance = more || position?.suffix;
      const start = advance ? loaded?.nextCursor ?? undefined : position?.cursor;
      const depth = advance ? scope.pages + 1 : position?.depth ?? 1;
      // Restart replaces the list from page one even if a draft target moved.
      const singlePage = more || mode === "restart" || recovery;
      let count = singlePage ? 1 : scope.pages;
      let voteTargetSeen = false;
      for (let i = 0; i < count; i++) {
        const cursor = start ?? result?.nextCursor ?? undefined;
        const page = receiptStatus === "held" ? "held" :
          await readThread(props.communityId, id, author, request, cursor);
        if (!valid()) return;
        if (receiptStatus !== "held") armIdleTimer();
        if (!page) {
          setData(undefined);
          setVotesUnavailable(false);
          setNotice(readFailure(more || (mode === "initial" && !draft().text.size)));
          return;
        }
        if (page === "held") {
          if (!await readHeld()) return;
          break;
        }
        if (cursor && cursor === page.nextCursor) throw new Error("Cursor did not advance");
        checkVotes(page);
        if (voteCheck && page.comments.some(row => row.id === voteCheck.commentId)) voteTargetSeen = true;
        for (const row of page.comments) positions.set(row, { cursor, depth: singlePage ? depth : i + 1 });
        if (loaded && (!eligible() || page.viewer?.access !== "verified")) result = undefined;
        else if (loaded && (recovery || loaded.comments.some(row => positions.get(row)?.suffix))) {
          result = replacePage(loaded, page, depth);
          count = depth;
          break;
        }
        const rows = new Map(result?.comments.map(row => [row.id, row]));
        const before = rows.size;
        for (const row of page.comments) rows.set(row.id, row);
        result = { ...page, comments: [...rows.values()] };
        if (!page.nextCursor) break;
        // New replies can move a target past the page where it was tapped.
        const missing = wanted.some(id => id && !skip.has(id) && !rows.has(id));
        if (!singlePage && i + 1 === count && missing && rows.size < page.commentCount && rows.size > before) count++;
      }
      // Only check a comment vote receipt when the fresh page did not include its target.
      let voteReceipt: boolean | "held" | undefined;
      if (!voteOnly && result && voteCheck && !voteTargetSeen && !superseded.has(voteCheck) &&
          eligible() && result.viewer?.access === "verified" &&
          voteCheck.authorId === author && voteCheck.communityId === props.communityId) {
        voteReceipt = await readReceipt(id, voteCheck, request);
        if (!valid()) return;
        armIdleTimer();
        if (voteReceipt === "held" && !await readHeld()) return;
      }
      // Only check a reply receipt on Retry when its parent is absent from the fresh thread.
      let replyReceipt: { commentId: string } | false | "held" | undefined;
      if (!voteOnly && result && replyCheck && !parent(replyCheck.parentId, result) &&
          eligible() && result.viewer?.access === "verified" &&
          replyCheck.authorId === author && replyCheck.communityId === props.communityId) {
        replyReceipt = await readReplyReceipt(id, replyCheck, request);
        if (!valid()) return;
        armIdleTimer();
        if (replyReceipt === "held" && !await readHeld()) return;
      }
      if (!voteOnly) scope.pages = more ? depth : count;
      const resolvedReply = replyReceipt && replyReceipt !== "held" && replyCheck &&
        eligible() && result?.viewer?.access === "verified"
        ? { command: replyCheck, commentId: replyReceipt.commentId } : undefined;
      if (resolvedReply) {
        const slot = await pendingCommentSlot(resolvedReply.command.communityId, id, resolvedReply.command.authorId, {
          kind: "comment", parentId: resolvedReply.command.parentId, body: resolvedReply.command.body,
        });
        if (!valid()) return;
        if (!slot || (slot.storedId === resolvedReply.command.requestId && !slot.clear(resolvedReply.command.requestId)))
          cleanupFailed = true;
      }
      // Restore a moved reply from the fetched rows, but never displace
      // another reply (even if its parent just disappeared) or a pending root.
      const saved = draft();
      const resolved: ReceiptCommand | ReplyCommand | undefined =
        receiptStatus === true && eligible() && result?.viewer?.access === "verified" &&
          (removal?.kind === "delete" || result.canRemoveOthers) ? removal
        : voteReceipt === true && eligible() && result?.viewer?.access === "verified" ? voteCheck
        : resolvedReply?.command;
      if (resolved && isCommentVote(resolved)) {
        for (const vote of votes) {
          if (vote !== resolved && vote.commentId === resolved.commentId &&
              vote.communityId === resolved.communityId && vote.authorId === resolved.authorId &&
              vote.version <= resolved.version)
            superseded.add(vote);
        }
      }
      if (result && resolved && isRemoval(resolved)) {
        // Surviving replies on other pages must lose the hidden parent, just like a fresh server read.
        result.comments = result.comments.filter(row => row.id !== resolved.commentId).map(row => {
          if (row.parentId !== resolved.commentId) return row;
          const child = { ...row, parentId: null };
          positions.set(child, positions.get(row)!);
          return child;
        });
      }
      const uncertain = saved.uncertain?.filter(item => item !== resolved && !superseded.has(item));
      const nextText = resolvedReply ? new Map(saved.text) : saved.text;
      let nextTarget = saved.target;
      if (resolvedReply) {
        if ((nextText.get(resolvedReply.command.parentId) ?? "").trim() === resolvedReply.command.body)
          nextText.delete(resolvedReply.command.parentId);
        if (nextTarget === resolvedReply.command.parentId) nextTarget = null;
      }
      const retry = !removal && !voteCheck && !resolvedReply && result && mode === "retry" &&
          nextTarget === null && !pendingComment()
        ? uncertain?.find(item => item.kind === "comment" && permitted(item, result)) : undefined;
      const target = retry?.kind === "comment" ? retry.parentId : nextTarget;
      if (saved.readback || resolved || superseded.size || target !== saved.target)
        save({ ...saved, text: nextText, target, uncertain, readback: undefined,
          tooFast: saved.tooFast?.command === resolved ? undefined : saved.tooFast },
          resolved && isRemoval(resolved) ? resolved.commentId : undefined);
      setVotesUnavailable(false);
      setData(voteOnly ?? result);
      // A recovered retry cannot distinguish a removed row from one beyond the loaded pages.
      const receipt: Readback | undefined = resolvedReply
        ? { commentId: resolvedReply.commentId, recovered: true } : saved.readback;
      const offPageId = typeof receipt === "object" && !result?.comments.some(row => row.id === receipt.commentId)
        ? receipt.commentId : "";
      // A changed page can still omit the saved comment. Keep its receipt until it appears.
      const previousId = feedback().offPageId;
      const keepReceipt = singlePage && result && previousId &&
        !result.comments.some(row => row.id === previousId);
      const warning = cleanupFailed ? " Couldn’t clear the request in this tab." : "";
      const confirmed = typeof receipt === "object" && receipt.recovered && offPageId ? recoveredNotice : savedNotice;
      if (receipt === "refused") setNotice(refused + warning);
      else if (receipt && (offPageId || voteOnly || cleanupFailed)) setNotice(confirmed + warning, offPageId);
      else if (!keepReceipt && superseded.size) setNotice("Your vote has changed since this request.");
      else if (!keepReceipt) setNotice(resolved && !uncertain?.length ? savedNotice : (endedNotice ?? ""));
      return voteOnly ?? result;
    } catch (error) {
      if (!valid()) return;
      if (error instanceof DiscussionSessionExpired) await suspend();
      else {
        if (!more) {
          setData(undefined);
          setVotesUnavailable(false);
        }
        setNotice(more ? unavailable : readFailure());
      }
    } finally {
      clearTimeout(idleTimer);
      if (idleStop) {
        scope.stop.signal.removeEventListener("abort", abortIdle!);
        if (scope.readStop === idleStop) scope.readStop = undefined;
      }
    }
  };
  const startBoundedRefresh = (scope: Scope, endedNotice?: string) => {
    if (!active(scope)) return;
    void read(scope, "refresh", false, undefined, endedNotice);
  };

  createEffect(identity, key => {
    const stored = drafts.get(draftKey());
    const scope: Scope = { key, stop: new AbortController(), pages: stored?.pages ?? 1 };
    current = scope;
    const author = props.session?.authorId;
    if (joining) {
      if (joining.song !== song() || (joining.author && joining.author !== author) ||
          (joining.csrf && joining.csrf !== props.session?.csrf)) joining = undefined;
      else if (author) {
        joining.author = author;
        if (!props.settling && !props.sessionPending) joining.csrf = props.session?.csrf;
        scope.pages = Math.max(scope.pages, joining.pages);
      }
    }
    setData(undefined);
    setVotesUnavailable(false);
    setNotice("");
    setDraft(stored ?? { target: null, text: new Map() });
    setBusy(scope, true);
    if (!props.settling && /^0x[0-9a-f]{64}$/.test(post() ?? "")) {
      // Clear cached scores and choices on pagehide and re-read fresh on
      // persisted restoration so bfcache cannot serve old values or zero.
      let restoreRead = false;
      const hide = () => {
        if (!active(scope)) return;
        scope.hidden = true;
        if (scope.inScan) return;
        const hadView = !!songVote() || votesHeld();
        const idle = !scope.attempting;
        scope.approved = undefined;
        setData(undefined);
        setVotesUnavailable(false);
        if (idle) {
          const hadRead = !!scope.readStop;
          scope.readStop?.abort();
          scope.readStop = undefined;
          setBusy(scope, false);
          if (hadView || hadRead) restoreRead = true;
        }
      };
      const show = (event: PageTransitionEvent) => {
        scope.hidden = false;
        if (!event.persisted || !active(scope) || scope.attempting || scope.scanEnd || busy()) return;
        if (restoreRead) {
          restoreRead = false;
          scope.restoreScanRead = false;
          setBusy(scope, true);
          void read(scope, "initial").finally(() => {
            if (!scope.readStop && !scope.attempting) setBusy(scope, false);
          });
        } else if (scope.restoreScanRead) {
          scope.restoreScanRead = false;
          startBoundedRefresh(scope);
        }
      };
      const reveal = () => {
        if (document.visibilityState === "hidden") return;
        scope.hidden = false;
        if (scope.restoreScanRead && active(scope) && !scope.attempting && !scope.scanEnd && !busy()) {
          scope.restoreScanRead = false;
          startBoundedRefresh(scope);
        }
      };
      window.addEventListener("pagehide", hide, { signal: scope.stop.signal });
      window.addEventListener("pageshow", show, { signal: scope.stop.signal });
      document.addEventListener("visibilitychange", reveal, { signal: scope.stop.signal });
      // Sign-in spent part of the tap budget. Include every private page
      // and the held-thread fallback, even if confirmation is still pending.
      if (author && joining) {
        const attempt = begin(scope, joining.until, joining);
        void read(scope, "initial", false, attempt).finally(attempt.finish);
      } else void read(scope, "initial").finally(() => {
        if (!scope.readStop && !scope.attempting) setBusy(scope, false);
      });
    }
    return () => scope.stop.abort();
  });
  onCleanup(() => { joining = undefined; current?.stop.abort(); });

  // The message names an hour without a date, so it goes once the wait is over.
  // A sleeping device can delay the timer. The refused command stays.
  const [waiting, setWaiting] = createSignal<Drafts["tooFast"]>();
  createEffect(() => [draft().tooFast, data()] as const, ([tooFast]) => {
    const check = () => { setWaiting(tooFast && Date.now() < tooFast.until ? tooFast : undefined); };
    check();
    if (!tooFast) return;
    const timer = setTimeout(check, tooFast.until - Date.now() + 1000);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  });

  const load = async (mode: LoadMode = "retry") => {
    const scope = current;
    if (!scope || !active(scope) || busy()) return;
    setBusy(scope, true);
    if (joining) joining.interrupted = true;
    const fresh = await read(scope, mode);
    if (!scope.readStop && !scope.attempting) setBusy(scope, false);
    return active(scope) && !!fresh && "comments" in fresh;
  };

  const actionRow = (command: Command) => {
    const id = command.kind === "comment" ? command.parentId : command.commentId;
    return id ? thread()?.comments.find(row => row.id === id) : undefined;
  };
  // A verification refresh can end before a displaced row even when the
  // draft parent is present. Check that tap from the earliest gap, once.
  const notVerified = () => songPageText(access() === "blocked" ? "palmTaken" : "notVerified");
  async function refreshAction(attempt: Attempt, command: Command, ended?: string) {
    const { scope, current } = attempt;
    const before = actionRow(command);
    if (!before || !positions.get(before)?.snapshot) return !!await read(scope, "refresh", false, attempt);
    const fresh = await read(scope, { recheck: before.id }, false, attempt);
    if (!fresh || !current() || !("comments" in fresh)) return false;
    if (!verified()) {
      setNotice(ended ?? notVerified());
      return false;
    }
    const row = actionRow(command);
    if (fresh.nextCursor && (!row || positions.get(row)?.snapshot))
      setNotice("Choose More comments, then try again.");
    else if (!row) setNotice("The original comment is no longer available.");
    else if (positions.get(row)?.snapshot || row.authorId !== before.authorId ||
        (isRemoval(command) && !permitted(command)))
      setNotice("This action is no longer available.");
    else if (command.kind === "vote" && row.voteVersion !== command.version)
      setNotice("Your vote has changed since this request.");
    else return true;
    return false;
  }

  async function send(attempt: Attempt, command: Command, slot?: PendingComment) {
    const { scope, current } = attempt;
    if (!current() || !props.session?.csrf || props.session.authorId !== command.authorId ||
        props.communityId !== command.communityId || !verified()) return;
    // Without a verification hook an explicit tap can still refer to a cached row.
    const row = actionRow(command);
    if (row && positions.get(row)?.snapshot &&
        (!await refreshAction(attempt, command) || !current() || !verified())) return;
    if (!permitted(command)) return;
    if (command.kind === "comment" && (command.parentId !== draft().target || command.body !== body())) return;
    if (!await ensureNamedMarker(attempt.signal) || !current()) {
      if (current()) setNotice("Couldn’t send this change. Please try again.");
      return;
    }
    const csrf = props.session?.csrf;
    if (!csrf || props.session?.authorId !== command.authorId || !verified()) return;
    // Only the final transport can turn a new draft into a possible delivery.
    // A retry already has an identity, even if this attempt never gets that far.
    const pending = draft().uncertain?.includes(command);
    const retrying = pending || !!slot?.storedId;
    let dispatched = false, storageFailed = false;
    let accepted: Acknowledgement | CommentWait | false;
    try {
      accepted = await sendCommand(post()!, csrf, command, attempt, (input, options) => {
        if (command.kind === "comment" && !slot?.reserve(command.requestId)) {
          storageFailed = true;
          throw new Error(storageFailure);
        }
        // Storage can block. Check again before handing bytes to fetch.
        if (!current()) {
          if (!retrying) slot?.clear(command.requestId);
          throw new Error("Discussion action expired");
        }
        dispatched = true;
        try { return fetch(input, options); }
        finally {
          // Synchronous, before awaiting even the headers. A thrown fetch is uncertain too.
          save({ ...draft(), ...(command.kind === "comment" && { tooFast: undefined }),
            ...(!pending && { uncertain: [command, ...(draft().uncertain ?? [])] }) });
        }
      });
    } catch (error) {
      if (!current()) return;
      if (!dispatched) {
        setNotice(storageFailed ? storageFailure : "Couldn’t send this change. Please try again.");
        return;
      }
      if (error instanceof DiscussionSessionExpired) {
        if (!retrying) {
          slot?.clear(command.requestId);
          save({ ...draft(), uncertain: without(command), readback: "refused" });
        }
        await suspend();
      } else await read(scope, isReceiptCommand(command) ? command : "refresh", false, attempt);
      return;
    }
    if (!current()) return;
    if (accepted instanceof CommentWait) {
      // Only comments get this answer. Anything else stays unconfirmed.
      if (command.kind !== "comment") {
        await read(scope, isReceiptCommand(command) ? command : "refresh", false, attempt);
        return;
      }
      // An earlier delivery of a retry can still arrive, so a retry stays pending.
      const cleared = retrying || !slot || slot.clear(command.requestId);
      save({ ...draft(), uncertain: retrying ? draft().uncertain : without(command),
        // An identity that could not be cleared counts as settled. Never send it again.
        tooFast: { until: accepted.until,
          command: cleared ? command : Object.freeze({ ...command, requestId: crypto.randomUUID() }) } });
      await read(scope, "refresh", !cleared, attempt);
      return;
    }
    if (!accepted && retrying) {
      await read(scope, isReceiptCommand(command) ? command : "refresh", false, attempt);
      return;
    }
    const cleared = !slot || slot.clear(command.requestId);
    const saved = { ...draft(), text: new Map(draft().text), uncertain: without(command) };
    if (accepted && command.kind === "comment") {
      saved.text.delete(command.parentId);
      saved.target = null;
    }
    const readback: Readback = !accepted ? "refused"
      : accepted === "saved" ? "saved"
      : { commentId: accepted.commentId, recovered: retrying };
    save({ ...saved, readback }, accepted && isRemoval(command) ? command.commentId : undefined);
    const fresh = await read(scope, "refresh", !cleared, attempt);
    if (fresh && current() && thread() && accepted && command.kind === "comment") focus();
  }
  // The current song and author scope the draft. Only an explicit selection
  // of the same action on the same target can reuse an unconfirmed request.
  const command = (action: Action, storedId?: string | null): Command => {
    const authorId = props.session!.authorId;
    const communityId = props.communityId;
    const { uncertain = [], tooFast } = draft();
    const pending = [...uncertain, ...(tooFast ? [tooFast.command] : [])].find(item => {
      if (item.authorId !== authorId || item.communityId !== communityId || item.kind !== action.kind) return false;
      if (item.kind === "comment")
        return action.kind === "comment" && item.parentId === action.parentId && item.body === action.body;
      if (action.kind === "comment" || item.commentId !== action.commentId) return false;
      return item.kind !== "vote" || (action.kind === "vote" && item.vote === action.vote && item.version === action.version);
    });
    return pending ?? Object.freeze({ ...action, communityId, authorId, requestId: storedId ?? crypto.randomUUID() });
  };

  async function authorize(attempt: Attempt, next: Command, rerun?: (nextAttempt: Attempt) => Promise<void>) {
    const { scope, current, signal } = attempt;
    const verify = props.integrations?.verifySongEngagement;
    if (!verify) return verified();
    const session = props.session;
    if (!current() || !eligible() || !session?.csrf || session.authorId !== next.authorId ||
        next.communityId !== props.communityId) return false;
    const leaseSignal = namedChatLease(session.csrf)?.signal ?? markerLeases.get(session.csrf);
    if (leaseSignal?.aborted) return false;

    let pageSignal: AbortSignal = scope.stop.signal;
    if (leaseSignal) {
      const pageStop = new AbortController();
      const abortPage = () => {
        scope.stop.signal.removeEventListener("abort", abortPage);
        leaseSignal.removeEventListener("abort", abortPage);
        pageStop.abort();
      };
      if (scope.stop.signal.aborted || leaseSignal.aborted) pageStop.abort();
      else {
        scope.stop.signal.addEventListener("abort", abortPage, { once: true });
        leaseSignal.addEventListener("abort", abortPage, { once: true });
      }
      pageSignal = pageStop.signal;
    }

    let scanDone = false;
    const onLeaseAbort = () => endScan("aborted");
    // The one end for every scan outcome, whether or not the page was ever left:
    // drop cached scores/choices, free the action at once, and start one bounded read.
    const endScan: ScanEnd = (outcome, endedNotice) => {
      if (scanDone) return;
      scanDone = true;
      if (scope.scanEnd === endScan) scope.scanEnd = undefined;
      scope.inScan = false;
      leaseSignal?.removeEventListener("abort", onLeaseAbort);
      scope.approved = undefined;
      if (outcome === "done") {
        // Keep the mounted form while refreshAction reads back fresh server state (35 s per page/receipt).
        scope.readingBack = true;
        attempt.allow(readLimit, true);
        return;
      }
      setData(undefined);
      setVotesUnavailable(false);
      if (endedNotice && active(scope)) setNotice(endedNotice);
      attempt.finish(outcome);
      if (outcome !== "session" && active(scope)) {
        if (scope.hidden || document.visibilityState === "hidden") scope.restoreScanRead = true;
        startBoundedRefresh(scope, endedNotice);
      }
    };

    const retry = rerun ? async (retrySignal?: AbortSignal) => {
      if (!active(scope) || busy() || scope.attempting || scope.scanEnd || retrySignal?.aborted) return;
      flush();
      setNotice("");
      const nextAttempt = begin(scope, Date.now() + readLimit);
      nextAttempt.allow(readLimit, true);
      let prepDone = false;
      const endPrep: ScanEnd = (outcome, endedNotice) => {
        if (prepDone) return;
        prepDone = true;
        if (scope.scanEnd === endPrep) scope.scanEnd = undefined;
        retrySignal?.removeEventListener("abort", onPrepCancel);
        scope.approved = undefined;
        setData(undefined);
        setVotesUnavailable(false);
        if (endedNotice && active(scope)) setNotice(endedNotice);
        nextAttempt.finish(outcome);
        if (outcome !== "session" && active(scope)) {
          if (scope.hidden || document.visibilityState === "hidden") scope.restoreScanRead = true;
          startBoundedRefresh(scope, endedNotice);
        }
      };
      const onPrepCancel = () => {
        if (scope.scanEnd) scope.scanEnd("aborted");
        else endPrep("aborted");
      };
      scope.scanEnd = endPrep;
      retrySignal?.addEventListener("abort", onPrepCancel, { once: true });
      try {
        if (!songVote()) {
          await read(scope, "retry", false, nextAttempt);
          flush();
        }
        if (!nextAttempt.current() || retrySignal?.aborted) {
          endPrep("aborted");
          return;
        }
        if (!songVote()) {
          nextAttempt.finish("ended");
          return;
        }
        await rerun(nextAttempt);
      } finally {
        retrySignal?.removeEventListener("abort", onPrepCancel);
        if (scope.scanEnd === endPrep) scope.scanEnd = undefined;
        nextAttempt.finish();
      }
    } : undefined;
    const onDismiss = () => {
      if (!active(scope) || scope.attempting || scope.scanEnd) return;
      setData(undefined);
      setVotesUnavailable(false);
      startBoundedRefresh(scope);
    };

    scope.scanEnd = endScan;
    attempt.allow(scanLimit);
    if (leaseSignal) leaseSignal.addEventListener("abort", onLeaseAbort, { once: true, signal });
    try {
      if (publicService && globalThis.window?.pirateAddressGuard && !namedChatLease(props.session?.csrf ?? "")) {
        const synced = await ensureNamedMarker(signal);
        if (!synced || !current()) {
          endScan("ended", current() ? notVerified() : undefined);
          return false;
        }
      }
      scope.inScan = true;
      const checked = await verify(Object.freeze({
        communityId: next.communityId, postId: post()!, authorId: next.authorId,
        get csrf() { return props.session?.csrf ?? session.csrf; },
        signal, current, command: next, pageSignal, retry, onDismiss,
      }));
      if (!current()) {
        endScan("aborted");
        return false;
      }
      if (!checked) {
        endScan("ended");
        return false;
      }
      endScan("done");
      const fresh = await refreshAction(attempt, next);
      scope.readingBack = false;
      if (!fresh || !current()) return false;
      attempt.allow(actionLimit);
      if (verified()) return true;
    } catch (error) {
      if (!current()) {
        endScan("aborted");
        return false;
      }
      if (error instanceof DiscussionSessionExpired) {
        endScan("session");
        await suspend();
        return false;
      }
      // Refused before the scan. Nothing was sent, so an unconfirmed request stays as it was.
      if (error instanceof CommentWait && next.kind === "comment") {
        save({ ...draft(), tooFast: { command: next, until: error.until } });
        endScan("ended");
        return false;
      }
      // A refusal may reflect a revoked membership or a removed post.
      const ended = error instanceof ScanEnded
        ? songPageText(error.refused ? "scanRefused" : "scanOver") : notVerified();
      endScan("ended", ended);
      return false;
    }
    if (current()) setNotice(notVerified());
    return false;
  }

  // Session settlement and the viewer GET may finish in either order. Wait
  // for both on the same visible song before consuming this particular tap.
  createEffect(
    () => [confirmed(), songVote(), busy()] as const,
    ([author, page, loading]) => {
      if (!author || !joining || loading || !page?.viewer) return;
      if (joining.intent.kind === "compose" && !("comments" in page)) {
        joining.interrupted = true;
        return;
      }
      const attempt = joining;
      joining = undefined;
      setConfirmed(undefined);
      if (page.viewer.authorId !== author || attempt.song !== song()) return;
      // A recovery read may reopen a composer, never start verification or
      // apply the old vote to a version first seen after the interruption.
      if ((attempt.interrupted || Date.now() >= attempt.until) && (attempt.intent.kind === "vote" || !canDraft())) {
        const id = attempt.intent.kind === "vote" ? attempt.intent.commentId : attempt.intent.parentId;
        const row = id ? thread()?.comments.find(item => item.id === id) : page;
        if (!row) setNotice("The original comment is no longer available.");
        else if (attempt.intent.kind === "vote" && row.viewerVote !== attempt.intent.vote && verified())
          setNotice("Tap again to vote.");
        return;
      }
      void request(attempt.intent, attempt.intent.kind === "vote" ? attempt.until : undefined);
    },
  );

  async function request(intent?: Intent, until = Date.now() + actionLimit, existing?: Attempt) {
    const scope = current;
    if (!scope || !active(scope) || !songVote() || (!existing && busy())) return;
    if (!thread() && !(intent?.kind === "vote" && intent.commentId === null)) return;
    // A fresh tap may arrive before the interrupted sign-in callback.
    if (joining && (Date.now() >= joining.until || (joining.interrupted && props.session))) joining = undefined;
    if (joining) return;
    const actionLocked = (existing ? false : busy()) || props.sessionPending || props.settling ||
      !!props.session?.blocked || (!verified() && !canJoin());
    // Verification may unlock the current draft. Only Send can submit it.
    if (intent ? actionLocked : !pendingComment() || missingParent() || !canJoin()) return;
    if (!props.session) {
      if (!intent) return;
      const attempt: Join = { song: song(), intent, pages: scope.pages, until };
      joining = attempt;
      setConfirmed(undefined);
      const author = await props.signInForSong!().catch(() => undefined);
      if (joining !== attempt) return;
      if (author && attempt.song === song()) setConfirmed(author);
      else joining = undefined;
      return;
    }
    scope.approved = undefined;
    const attempt = existing ?? begin(scope, until);
    try {
      if (!attempt.current()) return;
      if (!intent) {
        const pending = pendingComment();
        if (pending && await authorize(attempt, pending, nextAttempt => request(undefined, undefined, nextAttempt)) &&
            attempt.current() && pendingComment() === pending && permitted(pending))
          scope.approved = { command: pending, until: Date.now() + actionLimit };
        return;
      }
      const id = intent.kind === "vote" ? intent.commentId : intent.parentId;
      const row = () => id ? thread()?.comments.find(row => row.id === id) : songVote();
      const before = row();
      if (!before) {
        setNotice("The original comment is no longer available.");
        return;
      }
      const next = intent.kind === "vote" ? command({ ...intent, version: before.voteVersion }) : undefined;
      if (next && (!await authorize(attempt, next, nextAttempt => request(intent, undefined, nextAttempt)) || !attempt.current())) return;
      // Only Cancel can leave a saved reply whose parent has disappeared.
      if (intent.kind === "compose" && missingParent() && text()) return;
      const fresh = row();
      if (!fresh) {
        setNotice("The original comment is no longer available.");
      } else if (intent.kind === "compose") {
        save({ ...draft(), target: id });
        focus();
      } else if (next?.kind === "vote") {
        if (fresh.voteVersion !== next.version) setNotice("Your vote has changed since this request.");
        else if (fresh.viewerVote !== next.vote) {
          if (existing) attempt.allow(actionLimit);
          await send(attempt, next);
        }
      }
    } finally {
      if (!existing) attempt.finish();
    }
  }
  async function change(action: Action, existing?: Attempt) {
    const scope = current;
    const actionLocked = (existing ? false : busy()) || props.sessionPending || props.settling ||
      !!props.session?.blocked || (!verified() && !canJoin());
    if (!scope || !active(scope) || actionLocked || !canDraft()) return;
    if (!verified() && (action.kind !== "comment" || pendingComment())) return;
    const attempt = existing ?? begin(scope, Date.now() + actionLimit);
    try {
      const slot = action.kind === "comment"
        ? await pendingCommentSlot(props.communityId, post()!, props.session!.authorId, action) : undefined;
      if (!attempt.current()) return;
      if (action.kind === "comment" && !slot) {
        setNotice(storageFailure);
        return;
      }
      const next = command(action, slot?.storedId);
      if (!permitted(next)) return;
      const pending = draft().uncertain?.includes(next);
      const retrying = pending || !!slot?.storedId;
      // A separate Verify tap unlocks only this exact retry. It never sends.
      const approved = scope.approved?.command === next && Date.now() < scope.approved.until;
      scope.approved = undefined;
      if ((!approved && !await authorize(attempt, next, nextAttempt => change(action, nextAttempt))) || !attempt.current()) return;
      // An earlier Verify tap cannot vouch for membership at the later Send.
      // Without a hook, refresh reply and moderation targets before retrying.
      const needsRow = next.kind === "comment" ? next.parentId !== null : next.kind !== "vote";
      if (retrying && (approved || (needsRow && !props.integrations?.verifySongEngagement)) &&
          !await refreshAction(attempt, next)) return;
      if (!attempt.current() || (pending && !draft().uncertain?.includes(next))) return;
      if (existing) attempt.allow(actionLimit);
      await send(attempt, next, slot);
    } finally {
      if (!existing) attempt.finish();
    }
  }
  return {
    thread, songVote, votesHeld, verified, canJoin, canDraft, busy, locked, notice, text, target, replying, missingParent, tooLong, edit, load,
    moderation,
    canLoadParent: () => {
      const id = draft().target, row = target();
      return !!id && !!thread()?.nextCursor && !draft().removed?.has(id) && (!row || !!positions.get(row)?.suffix);
    },
    savedOffPage: () => !!thread() && !!feedback().offPageId,
    verify: () => request(),
    tooFastUntil: () => {
      const tooFast = waiting();
      return tooFast?.command.parentId === draft().target ? tooFast.until : undefined;
    },
    inputLocked, pendingComment: () => !!pendingComment(), uncertain: () => !!draft().uncertain?.length,
    bind: (element: HTMLInputElement) => { input = element; },
    vote: (commentId: string | null, vote: Vote) => request({ kind: "vote", commentId, vote }),
    compose: (parentId: string | null = null) => request({ kind: "compose", parentId }),
    cancelReply: () => {
      if (!locked() && canDraft()) {
        current!.approved = undefined;
        save({ ...draft(), target: null });
        focus();
      }
    },
    submit: () => !missingParent() && body() && !tooLong() && change({ kind: "comment", body: body(), parentId: draft().target }),
    moderate: (commentId: string, kind: "delete" | "remove") => change({ kind, commentId }),
  };
}
export type Discussion = ReturnType<typeof createSongDiscussion>;
