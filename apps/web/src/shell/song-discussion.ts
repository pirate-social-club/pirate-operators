import { createEffect, createSignal, onCleanup } from "solid-js";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { readThread, sendCommand, type Action, type Command, type Thread, type Vote } from "./song-discussion-client.ts";

interface Drafts {
  target: string | null;
  text: Map<string | null, string>;
  uncertain?: Command;
}
// Survives route changes only in this tab. No session credentials go into drafts.
const drafts = new Map<string, Drafts>();
type Intent = { kind: "compose"; parentId: string | null } | Omit<Extract<Action, { kind: "vote" }>, "version">;
const unavailable = "Couldn’t load comments. Please try again.";

export function createSongDiscussion(props: CommunityPagesProps, post: () => string | undefined) {
  const [data, setData] = createSignal<Thread>();
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [draft, setDraft] = createSignal<Drafts>({ target: null, text: new Map() });
  let input: HTMLInputElement | undefined;
  const song = () => JSON.stringify([props.communityId, post()]);
  const identity = () => JSON.stringify([song(), props.session?.authorId, props.session?.csrf,
    props.session?.blocked, props.settling, props.sessionPending]);
  const draftKey = () => JSON.stringify([song(), props.session?.authorId]);
  const viewer = () => props.session?.authorId;
  const thread = () => data() && current?.key === identity() ? data() : undefined;
  const access = () => thread()?.viewer?.access;
  const verified = () => access() === "verified" && !props.session?.blocked;
  const canJoin = () => props.session
    ? access() === "verify" && !!props.integrations?.verifySongEngagement
    : props.canSignIn && !!props.signInForSong;
  const locked = () => busy() || !!draft().uncertain || props.sessionPending || props.settling ||
    !!props.session?.blocked || (!verified() && !canJoin());
  const target = () => thread()?.comments.find(row => row.id === draft().target);
  const text = () => draft().text.get(draft().target) ?? "";
  const body = () => text().trim();
  const tooLong = () => Array.from(body()).length > 1000;
  const save = (value: Drafts) => {
    if (value.text.size || value.uncertain || value.target) drafts.set(draftKey(), value);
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
  const focus = () => requestAnimationFrame(() => input?.focus());

  type Scope = { key: string; stop: AbortController; pages: number; ready?: Promise<Thread | undefined> };
  let current: Scope | undefined;
  let joining: { song: string; author?: string } | undefined;
  const active = (scope: Scope) => scope === current && scope.key === identity() && !scope.stop.signal.aborted;
  const read = async (scope: Scope, more = false) => {
    const author = props.session?.authorId;
    const id = post()!;
    let result = more ? thread() : undefined;
    try {
      const count = more ? 1 : scope.pages;
      for (let i = 0; i < count; i++) {
        const cursor = result?.nextCursor ?? undefined;
        const page = await readThread(props.communityId, id, author, scope.stop.signal, cursor);
        if (!active(scope)) return;
        if (cursor && cursor === page.nextCursor) throw new Error("Cursor did not advance");
        const rows = new Map(result?.comments.map(row => [row.id, row]));
        for (const row of page.comments) rows.set(row.id, row);
        result = { ...page, comments: [...rows.values()] };
        if (!page.nextCursor) break;
      }
      if (more) scope.pages++;
      setData(result);
      setNotice("");
      if (draft().target && !result?.comments.some(row => row.id === draft().target))
        save({ ...draft(), target: null });
      return result;
    } catch {
      if (active(scope)) {
        if (!more) setData(undefined);
        setNotice(unavailable);
      }
    }
  };

  createEffect(identity, key => {
    const scope: Scope = { key, stop: new AbortController(), pages: 1 };
    current = scope;
    const author = props.session?.authorId;
    if (joining) {
      if (joining.song !== song() || (joining.author && joining.author !== author)) joining = undefined;
      else if (author) joining.author = author;
    }
    setData(undefined);
    setNotice("");
    setDraft(drafts.get(draftKey()) ?? { target: null, text: new Map() });
    setBusy(true);
    if (!props.settling && /^0x[0-9a-f]{64}$/.test(post() ?? "")) {
      scope.ready = read(scope).finally(() => { if (active(scope) && !joining) setBusy(false); });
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
    save({ ...draft(), uncertain: command });
    let accepted: boolean;
    try {
      accepted = await sendCommand(post()!, session.csrf, command, scope.stop.signal);
    } catch {
      if (active(scope)) await read(scope);
      return;
    }
    if (!active(scope)) return;
    const saved = { ...draft(), uncertain: undefined };
    if (accepted && command.kind === "comment") {
      saved.text.delete(command.parentId);
      saved.target = null;
    }
    save(saved);
    const fresh = await read(scope);
    if (fresh && !accepted) setNotice("Couldn’t save this change.");
    if (fresh && accepted && command.kind === "comment") focus();
  }
  const command = (action: Action): Command => ({
    ...action, communityId: props.communityId, authorId: props.session!.authorId, requestId: crypto.randomUUID(),
  });

  async function request(intent: Intent) {
    if (!thread() || locked() || joining) return;
    let scope = current!;
    setBusy(true);
    try {
      if (!props.session) {
        const attempt = { song: song() };
        joining = attempt;
        const author = await props.signInForSong!();
        if (joining !== attempt) return;
        joining = undefined;
        scope = current!;
        if (!author || !active(scope) || viewer() !== author || song() !== attempt.song) return;
        if (!await scope.ready || !active(scope)) return;
      }
      if (access() === "verify" && props.integrations?.verifySongEngagement) {
        const checked = await props.integrations.verifySongEngagement({
          communityId: props.communityId, postId: post()!, authorId: props.session!.authorId, signal: scope.stop.signal,
        });
        if (!checked || !active(scope)) return;
        if (!await read(scope) || !active(scope)) return;
      }
      if (!verified() || draft().uncertain) return;
      const id = intent.kind === "vote" ? intent.commentId : intent.parentId;
      const row = id ? thread()?.comments.find(row => row.id === id) : thread();
      if (!row) return;
      if (intent.kind === "compose") {
        save({ ...draft(), target: id });
        focus();
      } else if (row.viewerVote !== intent.vote) {
        await send(scope, command({ ...intent, version: row.voteVersion }));
      }
    } catch {
      joining = undefined;
      if (active(scope)) setNotice("Couldn’t verify your account.");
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
      await send(scope, next);
    } finally {
      if (active(scope)) setBusy(false);
    }
  }
  return {
    thread, verified, canJoin, busy, locked, notice, text, target, tooLong, edit, load,
    uncertain: () => !!draft().uncertain,
    bind: (element: HTMLInputElement) => { input = element; },
    vote: (commentId: string | null, vote: Vote) => request({ kind: "vote", commentId, vote }),
    compose: (parentId: string | null = null) => request({ kind: "compose", parentId }),
    submit: () => body() && !tooLong() && change({ kind: "comment", body: body(), parentId: draft().target }),
    moderate: (commentId: string, kind: "delete" | "remove") => change({ kind, commentId }),
    retry: () => change(),
  };
}
export type Discussion = ReturnType<typeof createSongDiscussion>;
