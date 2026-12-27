import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { pendingCommentSlot, type PendingComment } from "./pending-comment.ts";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { recheckSessionOn401 } from "../live/session-recheck.ts";
import {
  DiscussionSessionExpired, readSongVote, readThread, sendCommand,
  type Acknowledgement, type Action, type Command, type SongVote, type Thread, type Vote,
} from "./song-discussion-client.ts";

type Readback = "saved" | "refused" | { commentId: string; recovered: boolean };

interface Drafts {
  target: string | null;
  text: Map<string | null, string>;
  uncertain?: Command[];
  readback?: Readback;
  pages?: number;
}
// Survives route changes only in this tab. No session credentials go into drafts.
const drafts = new Map<string, Drafts>();
type Intent = { kind: "compose"; parentId: string | null } | Omit<Extract<Action, { kind: "vote" }>, "version">;
const storageFailure = "Couldn’t save the request in this tab. This attempt wasn’t sent.";
const savedNotice = "Change saved.";
const recoveredNotice = "Original request received.";
const refused = "Couldn’t save this change.";
const unavailable = "Couldn’t load comments. Please try again.";

export function createSongDiscussion(props: CommunityPagesProps, post: () => string | undefined) {
  const [data, setData] = createSignal<Thread | SongVote>();
  const [loading, setLoading] = createSignal(false);
  const [feedback, setFeedback] = createSignal({ message: "", offPage: false });
  const notice = () => feedback().message;
  const setNotice = (message: string, offPage = false) => setFeedback({ message, offPage });
  const [draft, setDraft] = createSignal<Drafts>({ target: null, text: new Map() });
  let input: HTMLInputElement | undefined;
  const song = () => JSON.stringify([props.communityId, post()]);
  const identity = createMemo(() => JSON.stringify([song(), props.session?.authorId, props.session?.csrf,
    props.session?.communityId, props.session?.blocked, props.settling, props.sessionPending,
    !!props.integrations?.verifySongEngagement]));
  const draftKey = () => JSON.stringify([song(), props.session?.authorId]);
  const songVote = (): Thread | SongVote | undefined => {
    const response = data();
    return current?.key === identity() ? response : undefined;
  };
  const thread = (): Thread | undefined => {
    const page = songVote();
    return page && "comments" in page ? page : undefined;
  };
  const access = () => songVote()?.viewer?.access;
  const eligible = () => !!props.session?.csrf && !props.session.blocked && !props.sessionPending && !props.settling &&
    (!props.session.communityId || props.session.communityId === props.communityId);
  const verified = () => access() === "verified" && eligible();
  const canJoin = () => props.session
    ? eligible() && access() === "verify" && !!props.integrations?.verifySongEngagement
    : songVote()?.participation === true && notice() !== unavailable && props.canSignIn && !!props.signInForSong;
  const canDraft = () => !!thread() && (verified() || (!!props.session && canJoin()));
  const parent = (id: string | null, page = thread()) =>
    page?.comments.find(row => row.id === id && row.parentId === null);
  const permitted = (next: Command, page = thread()) => {
    if (next.kind === "vote" && next.commentId === null) return songVote()?.voteVersion === next.version;
    if (!page) return false;
    if (next.kind === "vote")
      return page.comments.find(item => item.id === next.commentId)?.voteVersion === next.version;
    if (next.kind === "comment") return next.parentId === null || !!parent(next.parentId, page);
    return eligible() && page?.viewer?.access === "verified" &&
      page.comments.some(row => row.id === next.commentId && row.moderation === next.kind);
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
  const save = (value: Drafts) => {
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

  type Scope = { key: string; stop: AbortController; pages: number; pending?: boolean; approved?: Command };
  let current: Scope | undefined;
  type Join = { song: string; author?: string; csrf?: string; intent: Intent; pages: number; interrupted?: boolean };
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
    setNotice(readFailure());
    return recheckSessionOn401();
  };
  const read = async (scope: Scope, mode: "initial" | "more" | "retry" | "refresh" = "refresh", cleanupFailed = false) => {
    const more = mode === "more";
    scope.approved = undefined;
    const author = props.session?.authorId;
    const id = post()!;
    let result = more ? thread() : undefined;
    let voteOnly: SongVote | undefined;
    try {
      const intent = joining?.intent;
      const stored = drafts.get(draftKey());
      const pending = stored?.uncertain ?? [];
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
      let count = more ? 1 : scope.pages;
      for (let i = 0; i < count; i++) {
        const cursor = result?.nextCursor ?? undefined;
        const page = await readThread(props.communityId, id, author, scope.stop.signal, cursor);
        if (!active(scope)) return;
        if (!page) {
          setData(undefined);
          setNotice(readFailure(more || (mode === "initial" && !draft().text.size)));
          return;
        }
        if (page === "held") {
          // Drop all pages before waiting for a separate, cursor-free vote read.
          setData(undefined);
          result = undefined;
          scope.pages = 1;
          if (props.session?.communityId && props.session.communityId !== props.communityId)
            throw new DiscussionSessionExpired();
          voteOnly = await readSongVote(props.communityId, id, author, scope.stop.signal);
          if (!active(scope)) return;
          superseded.clear();
          checkVotes(voteOnly);
          break;
        }
        if (cursor && cursor === page.nextCursor) throw new Error("Cursor did not advance");
        checkVotes(page);
        const rows = new Map(result?.comments.map(row => [row.id, row]));
        const before = rows.size;
        for (const row of page.comments) rows.set(row.id, row);
        result = { ...page, comments: [...rows.values()] };
        if (!page.nextCursor) break;
        // New replies can move a target past the page where it was tapped.
        const missing = wanted.some(id => id && !rows.has(id));
        if (!more && i + 1 === count && missing && rows.size < page.commentCount && rows.size > before) count++;
      }
      if (!voteOnly) scope.pages = more ? scope.pages + 1 : count;
      // Restore a moved reply from the fetched rows, but never displace
      // another reply (even if its parent just disappeared) or a pending root.
      const saved = draft();
      const uncertain = saved.uncertain?.filter(item => !superseded.has(item));
      const retry = result && mode === "retry" && saved.target === null && !pendingComment()
        ? uncertain?.find(item => item.kind === "comment" && permitted(item, result)) : undefined;
      const target = retry?.kind === "comment" ? retry.parentId : saved.target;
      if (saved.readback || superseded.size || target !== saved.target)
        save({ ...saved, target, uncertain, readback: undefined });
      setData(voteOnly ?? result);
      // A recovered retry cannot distinguish a removed row from one beyond the loaded pages.
      const receipt = saved.readback;
      const offPage = typeof receipt === "object" && !result?.comments.some(row => row.id === receipt.commentId);
      const warning = cleanupFailed ? " Couldn’t clear the request in this tab." : "";
      const confirmed = typeof receipt === "object" && receipt.recovered && offPage ? recoveredNotice : savedNotice;
      if (receipt === "refused") setNotice(refused + warning);
      else if (receipt && (offPage || voteOnly || cleanupFailed)) setNotice(confirmed + warning, offPage);
      else if (superseded.size) setNotice("Your vote has changed since this request.");
      else setNotice("");
      return voteOnly ?? result;
    } catch (error) {
      if (!active(scope)) return;
      if (error instanceof DiscussionSessionExpired) await suspend();
      else {
        if (!more) setData(undefined);
        setNotice(more ? unavailable : readFailure());
      }
    }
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
    setNotice("");
    setDraft(stored ?? { target: null, text: new Map() });
    setBusy(scope, true);
    if (!props.settling && /^0x[0-9a-f]{64}$/.test(post() ?? "")) {
      void read(scope, "initial").finally(() => setBusy(scope, false));
    }
    return () => scope.stop.abort();
  });
  onCleanup(() => { joining = undefined; current?.stop.abort(); });

  const load = async (more = false) => {
    const scope = current;
    if (!scope || !active(scope) || busy()) return;
    setBusy(scope, true);
    if (joining) joining.interrupted = true;
    await read(scope, more ? "more" : "retry");
    setBusy(scope, false);
  };

  async function send(scope: Scope, command: Command, slot?: PendingComment) {
    const session = props.session;
    if (!active(scope) || !session?.csrf || session.authorId !== command.authorId ||
        props.communityId !== command.communityId || !verified()) return;
    if (!permitted(command)) return;
    if (command.kind === "comment" && (command.parentId !== draft().target || command.body !== body())) return;
    if (command.kind === "comment" && !slot?.reserve(command.requestId)) {
      setNotice(storageFailure);
      return;
    }
    // A recovered send can be refused before the service looks up the first receipt.
    const pending = draft().uncertain?.includes(command);
    const retrying = pending || !!slot?.storedId;
    if (!pending) save({ ...draft(), uncertain: [command, ...(draft().uncertain ?? [])] });
    let accepted: Acknowledgement | false;
    try {
      accepted = await sendCommand(post()!, session.csrf, command, scope.stop.signal);
    } catch (error) {
      if (!active(scope)) return;
      if (error instanceof DiscussionSessionExpired) {
        if (!retrying) {
          slot?.clear(command.requestId);
          save({ ...draft(), uncertain: without(command), readback: "refused" });
        }
        await suspend();
      } else await read(scope);
      return;
    }
    if (!active(scope)) return;
    if (!accepted && retrying) {
      await read(scope);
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
    save({ ...saved, readback });
    const fresh = await read(scope, "refresh", !cleared);
    if (fresh && thread() && accepted && command.kind === "comment") focus();
  }
  // The current song and author scope the draft. Only an explicit selection
  // of the same action on the same target can reuse an unconfirmed request.
  const command = (action: Action, storedId?: string | null): Command => {
    const authorId = props.session!.authorId;
    const communityId = props.communityId;
    const pending = draft().uncertain?.find(item => {
      if (item.authorId !== authorId || item.communityId !== communityId || item.kind !== action.kind) return false;
      if (item.kind === "comment")
        return action.kind === "comment" && item.parentId === action.parentId && item.body === action.body;
      if (action.kind === "comment" || item.commentId !== action.commentId) return false;
      return item.kind !== "vote" || (action.kind === "vote" && item.vote === action.vote && item.version === action.version);
    });
    return pending ?? Object.freeze({ ...action, communityId, authorId, requestId: storedId ?? crypto.randomUUID() });
  };

  async function authorize(scope: Scope, next: Command) {
    const verify = props.integrations?.verifySongEngagement;
    if (!verify) return verified();
    const session = props.session;
    if (!active(scope) || !eligible() || !session?.csrf || session.authorId !== next.authorId ||
        next.communityId !== props.communityId) return false;
    try {
      const checked = await verify(Object.freeze({
        communityId: next.communityId, postId: post()!, authorId: next.authorId, csrf: session.csrf,
        signal: scope.stop.signal, command: next,
      }));
      if (!checked || !active(scope) || verify !== props.integrations?.verifySongEngagement) return false;
      const fresh = await read(scope);
      if (!fresh || !active(scope) || verify !== props.integrations?.verifySongEngagement) return false;
      if (verified()) return true;
    } catch (error) {
      if (!active(scope)) return false;
      if (error instanceof DiscussionSessionExpired) {
        await suspend();
        return false;
      }
      // A refusal may reflect a revoked membership or a removed post.
      if (!await read(scope)) return false;
    }
    if (active(scope)) setNotice("Couldn’t verify your account.");
    return false;
  }

  // Session settlement and the viewer GET may finish in either order. Wait
  // for both on the same visible song before consuming this particular tap.
  createEffect(
    () => [confirmed(), songVote(), busy()] as const,
    ([author, page, loading]) => {
      if (!author || !joining || loading || !page?.viewer) return;
      const attempt = joining;
      joining = undefined;
      setConfirmed(undefined);
      if (page.viewer.authorId !== author || attempt.song !== song()) return;
      // A recovery read may reopen a composer, never start verification or
      // apply the old vote to a version first seen after the interruption.
      if (attempt.interrupted && (attempt.intent.kind === "vote" || !verified())) {
        const id = attempt.intent.kind === "vote" ? attempt.intent.commentId : attempt.intent.parentId;
        const row = id ? thread()?.comments.find(item => item.id === id) : page;
        if (!row) setNotice("The original comment is no longer available.");
        else if (attempt.intent.kind === "vote" && row.viewerVote !== attempt.intent.vote && verified())
          setNotice("Tap again to vote.");
        return;
      }
      void request(attempt.intent);
    },
  );

  async function request(intent?: Intent) {
    const scope = current;
    if (!scope || !active(scope) || !songVote() || busy()) return;
    if (!thread() && !(intent?.kind === "vote" && intent.commentId === null)) return;
    // A fresh tap may arrive before the interrupted sign-in callback.
    if (joining?.interrupted && props.session) joining = undefined;
    if (joining) return;
    // Verification may unlock the current draft. Only Send can submit it.
    if (intent ? locked() : !pendingComment() || missingParent() || !canJoin()) return;
    if (!props.session) {
      if (!intent) return;
      const attempt: Join = { song: song(), intent, pages: scope.pages };
      joining = attempt;
      setConfirmed(undefined);
      const author = await props.signInForSong!().catch(() => undefined);
      if (joining !== attempt) return;
      if (author && attempt.song === song()) setConfirmed(author);
      else joining = undefined;
      return;
    }
    scope.approved = undefined;
    setBusy(scope, true);
    try {
      if (!intent) {
        const pending = pendingComment();
        if (pending && await authorize(scope, pending) && pendingComment() === pending && permitted(pending))
          scope.approved = pending;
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
      if (next && (!await authorize(scope, next) || !active(scope))) return;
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
        else if (fresh.viewerVote !== next.vote) await send(scope, next);
      }
    } finally {
      setBusy(scope, false);
    }
  }
  async function change(action: Action) {
    const scope = current;
    if (!scope || !active(scope) || locked() || !canDraft()) return;
    if (!verified() && (action.kind !== "comment" || pendingComment())) return;
    setBusy(scope, true);
    try {
      const slot = action.kind === "comment"
        ? await pendingCommentSlot(props.communityId, post()!, props.session!.authorId, action) : undefined;
      if (!active(scope)) return;
      if (action.kind === "comment" && !slot) {
        setNotice(storageFailure);
        return;
      }
      const next = command(action, slot?.storedId);
      if (!permitted(next)) return;
      const pending = draft().uncertain?.includes(next);
      const retrying = pending || !!slot?.storedId;
      // A separate Verify tap unlocks only this exact retry. It never sends.
      const approved = scope.approved === next;
      scope.approved = undefined;
      if ((!approved && !await authorize(scope, next)) || !active(scope)) return;
      // An earlier Verify tap cannot vouch for membership at the later Send.
      // Without a hook, refresh reply and moderation targets before retrying.
      const needsRow = next.kind === "comment" ? next.parentId !== null : next.kind !== "vote";
      if (retrying && (approved || (needsRow && !props.integrations?.verifySongEngagement)) && !await read(scope)) return;
      if (!active(scope) || (pending && !draft().uncertain?.includes(next))) return;
      await send(scope, next, slot);
    } finally {
      setBusy(scope, false);
    }
  }
  return {
    thread, songVote, verified, canJoin, canDraft, busy, locked, notice, text, target, replying, missingParent, tooLong, edit, load,
    savedOffPage: () => !!thread() && feedback().offPage,
    verify: () => request(),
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
