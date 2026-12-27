import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { recheckSessionOn401 } from "../live/session-recheck.ts";
import { DiscussionSessionExpired, readThread, sendCommand, type Action, type Command, type Thread, type Vote } from "./song-discussion-client.ts";

interface Drafts {
  target: string | null;
  text: Map<string | null, string>;
  uncertain?: Command;
  readback?: "saved" | "refused";
  pages?: number;
}
// Survives route changes only in this tab. No session credentials go into drafts.
const drafts = new Map<string, Drafts>();
type Intent = { kind: "compose"; parentId: string | null } | Omit<Extract<Action, { kind: "vote" }>, "version">;
const refused = "Couldn’t save this change.";
const unavailable = "Couldn’t load comments. Please try again.";

export function createSongDiscussion(props: CommunityPagesProps, post: () => string | undefined) {
  const [data, setData] = createSignal<Thread>();
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [draft, setDraft] = createSignal<Drafts>({ target: null, text: new Map() });
  let input: HTMLInputElement | undefined;
  const song = () => JSON.stringify([props.communityId, post()]);
  const identity = createMemo(() => JSON.stringify([song(), props.session?.authorId, props.session?.csrf,
    props.session?.communityId, props.session?.blocked, props.settling, props.sessionPending]));
  const draftKey = () => JSON.stringify([song(), props.session?.authorId]);
  const thread = () => {
    const response = data();
    return current?.key === identity() ? response : undefined;
  };
  const access = () => thread()?.viewer?.access;
  const eligible = () => !!props.session?.csrf && !props.session.blocked && !props.sessionPending && !props.settling &&
    (!props.session.communityId || props.session.communityId === props.communityId);
  const verified = () => access() === "verified" && eligible();
  const canJoin = () => props.session
    ? eligible() && access() === "verify" && !!props.integrations?.verifySongEngagement
    : thread()?.participation === true && notice() !== unavailable && props.canSignIn && !!props.signInForSong;
  const locked = () => busy() || !!draft().uncertain || props.sessionPending || props.settling ||
    !!props.session?.blocked || (!verified() && !canJoin());
  const target = () => thread()?.comments.find(row => row.id === draft().target);
  const replying = () => draft().target !== null;
  const missingParent = () => replying() && !target();
  const text = () => draft().text.get(draft().target) ?? "";
  const body = () => text().trim();
  const tooLong = () => Array.from(body()).length > 1000;
  const save = (value: Drafts) => {
    // Reopen enough pages to restore a reply on Back, including its parent.
    value.pages = value.target ? current?.pages : undefined;
    if (value.text.size || value.uncertain || value.readback || value.target) drafts.set(draftKey(), value);
    else drafts.delete(draftKey());
    setDraft(value);
  };
  const edit = (value: string) => {
    if (!verified() || draft().uncertain) return;
    const next = new Map(draft().text);
    if (value) next.set(draft().target, value);
    else next.delete(draft().target);
    save({ ...draft(), text: next });
  };
  const focus = () => {
    const scope = current;
    requestAnimationFrame(() => { if (scope && active(scope)) input?.focus(); });
  };

  type Scope = { key: string; stop: AbortController; pages: number; approved?: Command };
  let current: Scope | undefined;
  type Join = { song: string; author?: string; csrf?: string; intent: Intent; pages: number };
  let joining: Join | undefined;
  const [confirmed, setConfirmed] = createSignal<string>();
  const active = (scope: Scope) => scope === current && scope.key === identity() && !scope.stop.signal.aborted;
  // A missing optional route is quiet until a writer needs readback. Never
  // include draft text or offer a write on the strength of an old viewer.
  const readFailure = (optional = false) => {
    if (draft().uncertain) return "Couldn’t confirm your change. " + unavailable;
    if (draft().readback) return (draft().readback === "saved" ? "Change saved. " : refused + " ") + unavailable;
    return optional ? "" : unavailable;
  };
  const suspend = () => {
    // A failed recheck can keep the old session. Only a new thread can grant access.
    joining = undefined;
    setData(undefined);
    setNotice(readFailure());
    return recheckSessionOn401();
  };
  const read = async (scope: Scope, more = false) => {
    scope.approved = undefined;
    const author = props.session?.authorId;
    const id = post()!;
    let result = more ? thread() : undefined;
    try {
      const intent = joining?.intent;
      const pending = draft().uncertain;
      const vote = pending?.kind === "vote" ? pending : undefined;
      const wanted = (intent?.kind === "vote" ? intent.commentId : intent?.parentId) ?? draft().target;
      let superseded = false;
      let count = more ? 1 : scope.pages;
      for (let i = 0; i < count; i++) {
        const cursor = result?.nextCursor ?? undefined;
        const page = await readThread(props.communityId, id, author, scope.stop.signal, cursor);
        if (!active(scope)) return;
        if (!page) {
          setData(undefined);
          setNotice(readFailure(more || !draft().text.size));
          joining = undefined;
          return;
        }
        if (cursor && cursor === page.nextCursor) throw new Error("Cursor did not advance");
        // Inspect only freshly fetched rows. More also retains older rows for display.
        if (vote && page.viewer?.authorId === vote.authorId && page.communityId === vote.communityId) {
          const target = vote.commentId === null ? page : page.comments.find(row => row.id === vote.commentId);
          if (target && target.voteVersion > vote.version) superseded = true;
        }
        const rows = new Map(result?.comments.map(row => [row.id, row]));
        const before = rows.size;
        for (const row of page.comments) rows.set(row.id, row);
        result = { ...page, comments: [...rows.values()] };
        if (!page.nextCursor) break;
        // New replies can move a target past the page where it was tapped.
        const missing = (wanted && !rows.has(wanted)) || (vote?.commentId && !rows.has(vote.commentId));
        if (!more && i + 1 === count && missing && rows.size < page.commentCount && rows.size > before) count++;
      }
      scope.pages = more ? scope.pages + 1 : count;
      setData(result);
      const outcome = draft().readback;
      if (outcome) {
        save({ ...draft(), readback: undefined });
        setNotice(outcome === "refused" ? refused : "");
      } else if (superseded && draft().uncertain === vote) {
        save({ ...draft(), uncertain: undefined });
        setNotice("Your vote has changed since this request.");
      } else setNotice("");
      return result;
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
    setBusy(true);
    if (!props.settling && /^0x[0-9a-f]{64}$/.test(post() ?? "")) {
      void read(scope).finally(() => { if (active(scope)) setBusy(false); });
    }
    return () => scope.stop.abort();
  });
  onCleanup(() => { joining = undefined; current?.stop.abort(); });

  const load = async (more = false) => {
    const scope = current;
    if (!scope || !active(scope) || busy()) return;
    setBusy(true);
    await read(scope, more);
    if (active(scope)) setBusy(false);
  };

  async function send(scope: Scope, command: Command) {
    const session = props.session;
    if (!active(scope) || !session?.csrf || session.authorId !== command.authorId ||
        props.communityId !== command.communityId || !verified()) return;
    const retrying = !!draft().uncertain;
    save({ ...draft(), uncertain: command });
    let accepted: boolean;
    try {
      accepted = await sendCommand(post()!, session.csrf, command, scope.stop.signal);
    } catch (error) {
      if (!active(scope)) return;
      if (error instanceof DiscussionSessionExpired) {
        if (!retrying) save({ ...draft(), uncertain: undefined, readback: "refused" });
        await suspend();
      } else await read(scope);
      return;
    }
    if (!active(scope)) return;
    // A retry can be refused before the service looks up the first receipt.
    if (!accepted && retrying) {
      await read(scope);
      return;
    }
    const saved = { ...draft(), text: new Map(draft().text), uncertain: undefined };
    if (accepted && command.kind === "comment") {
      saved.text.delete(command.parentId);
      saved.target = null;
    }
    save({ ...saved, readback: accepted ? "saved" : "refused" });
    const fresh = await read(scope);
    if (fresh && accepted && command.kind === "comment") focus();
  }
  const command = (action: Action): Command => Object.freeze({
    ...action, communityId: props.communityId, authorId: props.session!.authorId, requestId: crypto.randomUUID(),
  });

  async function authorize(scope: Scope, next?: Command) {
    const verify = props.integrations?.verifySongEngagement;
    if (!verify || (!next && verified())) return verified();
    try {
      const checked = await verify({
        communityId: props.communityId, postId: post()!, authorId: props.session!.authorId,
        signal: scope.stop.signal, command: next,
      });
      if (!checked || !active(scope)) return false;
      const fresh = await read(scope);
      if (!fresh || !active(scope)) return false;
      if (verified()) return true;
    } catch {
      // A cancelled or failed verification cannot authorize a command.
    }
    if (active(scope)) setNotice("Couldn’t verify your account.");
    return false;
  }

  // Session settlement and the viewer GET may finish in either order. Wait
  // for both on the same visible song before consuming this particular tap.
  createEffect(
    () => [confirmed(), thread(), busy()] as const,
    ([author, page, loading]) => {
      if (!author || !joining || loading || !page?.viewer) return;
      const attempt = joining;
      joining = undefined;
      setConfirmed(undefined);
      if (page.viewer.authorId === author && attempt.song === song()) void request(attempt.intent);
    },
  );

  async function request(intent?: Intent) {
    if (!thread() || joining || busy()) return;
    // Verification alone may unlock an uncertain command. Only Retry can send it.
    if (intent ? locked() : !draft().uncertain || !canJoin()) return;
    if (!props.session) {
      if (!intent) return;
      const attempt: Join = { song: song(), intent, pages: current!.pages };
      joining = attempt;
      setConfirmed(undefined);
      const author = await props.signInForSong!().catch(() => undefined);
      if (joining !== attempt) return;
      if (author && attempt.song === song()) setConfirmed(author);
      else joining = undefined;
      return;
    }
    const scope = current!;
    setBusy(true);
    try {
      if (!intent) {
        const pending = draft().uncertain;
        if (pending && await authorize(scope, pending) && draft().uncertain === pending) scope.approved = pending;
        return;
      }
      const id = intent.kind === "vote" ? intent.commentId : intent.parentId;
      const row = () => id ? thread()?.comments.find(row => row.id === id) : thread();
      const before = row();
      if (!before) {
        setNotice("The original comment is no longer available.");
        return;
      }
      const next = intent.kind === "vote" ? command({ ...intent, version: before.voteVersion }) : undefined;
      if (!await authorize(scope, next) || !active(scope)) return;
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
      if (active(scope)) setBusy(false);
    }
  }
  async function change(action?: Action) {
    const scope = current;
    if (!scope || !active(scope) || busy() || !verified() || (action && locked())) return;
    const next = action ? command(action) : draft().uncertain;
    if (!next) return;
    setBusy(true);
    try {
      // A separate Verify tap unlocks only this exact retry. It never sends.
      const approved = scope.approved === next;
      scope.approved = undefined;
      if (!approved && !await authorize(scope, next)) return;
      if (!active(scope) || (!action && draft().uncertain !== next)) return;
      if (action?.kind === "comment" && missingParent()) return;
      if (action && (action.kind === "delete" || action.kind === "remove") &&
          !thread()?.comments.some(row => row.id === action.commentId && row.moderation === action.kind)) return;
      await send(scope, next);
    } finally {
      if (active(scope)) setBusy(false);
    }
  }
  return {
    thread, verified, canJoin, busy, locked, notice, text, target, replying, missingParent, tooLong, edit, load,
    verify: () => request(),
    uncertain: () => !!draft().uncertain,
    bind: (element: HTMLInputElement) => { input = element; },
    vote: (commentId: string | null, vote: Vote) => request({ kind: "vote", commentId, vote }),
    compose: (parentId: string | null = null) => request({ kind: "compose", parentId }),
    cancelReply: () => {
      if (!locked() && verified()) {
        save({ ...draft(), target: null });
        focus();
      }
    },
    submit: () => !missingParent() && body() && !tooLong() && change({ kind: "comment", body: body(), parentId: draft().target }),
    moderate: (commentId: string, kind: "delete" | "remove") => change({ kind, commentId }),
    retry: () => change(),
  };
}
export type Discussion = ReturnType<typeof createSongDiscussion>;
