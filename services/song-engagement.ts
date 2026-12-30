import { accountSession, authenticatedWrite, type AccountSession, type AuthContext } from "../packages/community/accounts.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import { CommunityError, exact, hashJson, hashText, insist, integer, jsonBody, object, text, token } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { moderationReceiptQuery, replyReceiptQuery, voteReceiptQuery } from "../packages/community/member-actions.ts";
import { heldAfterReturn } from "./return-hold.ts";
import { web2RewardProfile } from "../packages/rewards/validation.ts";
import { songShownFence } from "./song-changes.ts";
import { songMembership } from "./song-membership.ts";
import { membershipStore, songEngagementScope } from "./song-verification.ts";
import { discussionOpen, readSongVotes, readThread, requireDiscussion } from "./song-thread.ts";
import type { UpgradeHold } from "./upgrade-hold.ts";

type Action =
  | { kind: "vote"; commentId: string | null; choice: number; version: number }
  | { kind: "comment"; parentId: string | null; body: string }
  | { kind: "remove" | "delete"; commentId: string };
interface Scope {
  purpose: "song-engagement";
  action: Action["kind"] | "read";
  communityId: string;
  postId: string;
  accountId: string;
  sessionHash: string;
  command?: string;
}
/** A trusted service must return the same opaque subject across accounts and
 * actions in this community. Null requires verification. Failure denies access. */
export interface SongVerification {
  (scope: Readonly<Scope>, signal: AbortSignal): Promise<(Scope & {
    subject: string; expiresAt: number; current?: () => boolean; readBack?: () => void; consumed?: () => void;
  }) | null>;
  /** Local readiness only. Never open or poll on a guest read. */
  available?(communityId: string): boolean;
  interact?(scope: Readonly<Scope>, step: "open" | "poll" | "cancel", signal: AbortSignal,
    confirm: () => Promise<void>): Promise<{ state: "pending" | "complete" | "cancelled"; launchUrl?: string }>;
}

function available(check: SongVerification, communityId: string) {
  try { return check.available?.(communityId) === true; } catch { return false; }
}

async function approval(check: SongVerification | undefined, scope: Scope, signal: AbortSignal) {
  if (!check) return { access: "unavailable" };
  try {
    const grant = await check(Object.freeze(scope), signal);
    if (grant === null) return { access: "verify" };
    if (grant.purpose === scope.purpose && grant.communityId === scope.communityId && grant.postId === scope.postId &&
        grant.accountId === scope.accountId && grant.sessionHash === scope.sessionHash && grant.action === scope.action &&
        grant.command === scope.command &&
        Number.isSafeInteger(grant.expiresAt) &&
        typeof grant.subject === "string" && grant.subject.trim() && grant.subject.length <= 512)
      return { access: "verified", expiresAt: grant.expiresAt, current: grant.current, readBack: grant.readBack,
        consumed: grant.consumed,
        subject: hashJson([scope.purpose, scope.communityId, grant.subject]) };
  } catch { /* Provider errors and proof material stay private. */ }
  return { access: "unavailable" };
}

function commentId(value: unknown) {
  insist(typeof value === "string" && /^[0-9a-f]{64}$/.test(value), "invalid_comment");
  return value;
}
function parse(body: Record<string, unknown>): Action {
  const keys = ["communityId", "authorId", "requestId", "kind"];
  switch (body.kind) {
    case "vote":
      exact(body, [...keys, "vote", "commentId", "version"]);
      insist(body.vote === "up" || body.vote === "down" || body.vote === null, "invalid_vote");
      return { kind: body.kind, commentId: body.commentId === null ? null : commentId(body.commentId),
        choice: body.vote === null ? 0 : body.vote === "up" ? 1 : -1,
        version: integer(body.version, 0, Number.MAX_SAFE_INTEGER - 1) };
    case "comment": {
      exact(body, [...keys, "body", "parentId"]);
      const value = text(body.body, 16384).trim();
      insist(value && [...value].length <= 1000, "invalid_comment");
      return { kind: body.kind, parentId: body.parentId === null ? null : commentId(body.parentId), body: value };
    }
    case "delete":
    case "remove":
      exact(body, [...keys, "commentId"]);
      return { kind: body.kind, commentId: commentId(body.commentId) };
    default: insist(false, "invalid_action");
  }
}

type SongSession = AccountSession & {
  memberScope?: { origin: string; scope: (config: CommunityConfig) => string };
};

interface Thread {
  db: D1Database;
  context: AuthContext;
  postId: string;
  now: () => number;
  verify?: SongVerification;
  /** The installed server's signed settings omit discussion or turn it off. */
  unselected?: boolean;
  upgradeHold?: UpgradeHold["UPGRADE_HOLD"];
  settled: () => Promise<CommunityConfig>;
  published: () => Promise<{ controller: string; transaction: string; pageApproved: boolean }>;
}

/** Accept only the disabled profile that setup writes for this community
 * (`hostServices`). It never shares its app with prizes. Any doubt is false. */
export function discussionTurnedOff(profile: unknown, communityId: string, rewards?: string) {
  if (typeof profile !== "string") return false;
  try {
    const row = object(JSON.parse(profile)), scope = songEngagementScope(communityId);
    exact(row, ["schema", "enabled", "purpose", "communityId", "appId", "scope"]);
    return row.schema === "pirate.song-engagement/1" && row.enabled === false && row.purpose === "song-engagement" &&
      row.communityId === communityId && row.scope === scope && scope !== "0" &&
      typeof row.appId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(row.appId) &&
      (rewards === undefined || web2RewardProfile(rewards).veryAppId !== row.appId);
  } catch {
    return false;
  }
}

// New comments and replies in any one hour, on all songs of the community.
// The amounts are first estimates. Nothing stored depends on them.
const COMMENT_WINDOW = 3_600_000;
const MEMBER_COMMENTS = 30;
const COMMUNITY_COMMENTS = 600;

/** When the next comment fits, or NULL if one fits now. Comments of the hour are
 * always among the newest COMMUNITY_COMMENTS rows, so a long history costs
 * nothing: the plus sign keeps SQLite on the row order. A deleted comment keeps
 * its row and its place. A time far ahead comes from a wrong clock. */
function commentWait(communityId: string, account: string, at: number) {
  const recent = `SELECT created_at FROM (SELECT account_id, created_at FROM song_comments WHERE +community_id=?
    ORDER BY seq DESC LIMIT ${COMMUNITY_COMMENTS}) WHERE created_at>? AND created_at<?`;
  const values = [communityId, at - COMMENT_WINDOW, at + COMMENT_WINDOW];
  return {
    sql: `(SELECT max(created_at)+${COMMENT_WINDOW} FROM (
      SELECT * FROM (${recent} ORDER BY created_at DESC LIMIT 1 OFFSET ${COMMUNITY_COMMENTS - 1})
      UNION ALL SELECT * FROM (${recent} AND account_id=? ORDER BY created_at DESC LIMIT 1 OFFSET ${MEMBER_COMMENTS - 1})))`,
    values: [...values, ...values, account],
  };
}

function tooFast(until: unknown, at: number) {
  return new CommunityError("song_comments_too_fast", 429, { retryAfter: Math.ceil((Number(until) - at) / 1000) });
}

/** The comment that a reply, vote or removal refers to can still be used. */
function commentShown(communityId: string, postId: string, id: string, author?: string) {
  return {
    sql: `EXISTS (SELECT 1 FROM song_comments WHERE community_id=? AND post_id=? AND id=? AND body IS NOT NULL
      AND NOT ${isBlocked("song_comments.account_id")}${author === undefined ? "" : " AND account_id=?"})`,
    values: [communityId, postId, id, ...(author === undefined ? [] : [author])],
  };
}

const receiptSearch = new RegExp("^" + moderationReceiptQuery + "$");
const voteReceiptSearch = new RegExp("^" + voteReceiptQuery + "$");
const replyReceiptSearch = new RegExp("^" + replyReceiptQuery + "$");

export async function songEngagement(request: Request, thread: Thread, anonymous: boolean) {
  const { db, context, postId, now, verify } = thread, { communityId } = context;
  const { search } = new URL(request.url), write = request.method === "POST";
  insist(request.method === "GET" || (write && !anonymous), "method_not_allowed", 405);
  // A 404 hides the optional controls. It holds after a return too: setup gives a
  // returned site the choice of the lost one, so there are no comments to hold back.
  // Every write goes on below.
  if (thread.unselected && !write && thread.upgradeHold) throw new CommunityError("not_found", 404);
  const voteRead = !write && search === "?view=vote";
  const moderationLookup = !write && !anonymous && receiptSearch.exec(search);
  const voteLookup = !write && !anonymous && !moderationLookup && voteReceiptSearch.exec(search);
  const replyLookup = !write && !anonymous && !moderationLookup && !voteLookup && replyReceiptSearch.exec(search);
  const lookup = moderationLookup || voteLookup || replyLookup;
  insist(!search || voteRead || lookup || (!write && /^\?cursor=[0-9a-f]{64}$/.test(search)), "invalid_cursor");
  const session: SongSession | undefined = anonymous ? undefined : write ? await authenticatedWrite(request, db, context)
    : await accountSession(request, db, context, now(), { evenBlocked: true });
  const body: Record<string, unknown> | undefined = write ? await jsonBody(request, 16384) : moderationLookup ? {
    requestId: moderationLookup[1], kind: moderationLookup[2], commentId: moderationLookup[3],
    communityId: moderationLookup[4], authorId: moderationLookup[5],
  } : voteLookup ? {
    requestId: voteLookup[1], kind: voteLookup[2], commentId: voteLookup[3],
    vote: voteLookup[4] === "null" ? null : voteLookup[4], version: Number(voteLookup[5]),
    communityId: voteLookup[6], authorId: voteLookup[7],
  } : replyLookup ? {
    requestId: replyLookup[1], kind: replyLookup[2], parentId: replyLookup[3], bodyHash: replyLookup[4],
    communityId: replyLookup[5], authorId: replyLookup[6],
  } : undefined;
  let requestId: string | undefined;
  if (body) {
    insist(body.communityId === communityId, "wrong_community", 409);
    insist(body.authorId === session!.author_id, "wrong_author", 403);
    insist(typeof body.requestId === "string" &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.requestId), "invalid_request_id");
    requestId = body.requestId;
  }
  const step = body?.verification;
  if (step !== undefined) {
    insist(step === "open" || step === "poll" || step === "cancel", "invalid_verification");
    delete body!.verification;
  }
  const action: Action | { kind: "comment"; parentId: string; bodyHash: string } | undefined =
    replyLookup ? { kind: "comment", parentId: commentId(replyLookup[3]), bodyHash: replyLookup[4] }
    : body ? parse(body) : undefined;
  const { controller, transaction, pageApproved } = await thread.published();
  const owner = session?.wallet.toLowerCase() === controller.toLowerCase();
  if (action?.kind === "remove") insist(owner, "song_operator_required", 403);
  // After a return all of this waits for "Start comments". Until then the owner
  // reads the comments and removes some, because the copy can hold what was deleted
  // since. Votes stay closed for the owner too.
  const cleaning = owner && !voteRead && (!action || action.kind === "remove" || action.kind === "delete");
  let held = false;
  const requireReleasedComments = async () => {
    held = await heldAfterReturn({ DB: db, UPGRADE_HOLD: thread.upgradeHold }, "comments");
    requireDiscussion(held && !cleaning ? 0 : 1);
  };
  // Check before participation or verification, including commands that look
  // up a parent directly, vote-only songs, ?view=vote reads and replays.
  await requireReleasedComments();
  const discussion = voteRead || (action?.kind === "vote" && action.commentId === null)
    ? { sql: "1", values: [] } : { sql: discussionOpen, values: [communityId, postId] };
  const schema = await db.prepare(`SELECT ${discussion.sql} AS discussionOpen,
    EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_memberships') AS memberships,
    EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_commands') AS installed`).bind(...discussion.values).first();
  requireDiscussion(schema?.discussionOpen);
  const installed = schema?.installed ? schema : null;
  const store = verify && membershipStore(verify);
  const admitted = !store || (installed?.memberships && store.database === db);
  const ready = installed && admitted && verify && available(verify, communityId);
  const service = installed && admitted && (!verify?.available || ready) ? verify : undefined;
  const member = store && service && session && !session.blocked
    ? await songMembership(db, communityId, session, store.issuer) : undefined;
  const scope: Scope | undefined = session && {
    communityId, accountId: session.account_id, sessionHash: session.session_hash,
    purpose: "song-engagement", action: action?.kind ?? "read", postId,
    ...(body && { command: hashJson([communityId, postId, session.account_id, body]) }),
  };
  const authority = async () => {
    insist(!request.signal.aborted, "request_cancelled", 409);
    const current = await thread.settled();
    if (store) {
      insist(service && available(service, communityId), "verification_unavailable", 503);
      insist(controller.toLowerCase() === current.controller.toLowerCase(), "community_authority_changed", 409);
    }
    const page = session!.memberScope;
    if (page) insist(page.scope(current) === page.origin, "community_authority_changed", 409);
    const currentOwner = session!.wallet.toLowerCase() === current.controller.toLowerCase();
    if (action?.kind === "remove") insist(currentOwner, "song_operator_required", 403);
    return owner && currentOwner;
  };
  const shown = songShownFence(communityId, postId);
  const visible = {
    sql: shown.sql + ` AND EXISTS (SELECT 1 FROM public_post_revisions r
      WHERE r.community_id=? AND r.post_id=? AND r.transaction_hash=? AND r.quarantined=0
        AND r.revision=(SELECT max(revision) FROM public_post_revisions
          WHERE community_id=r.community_id AND post_id=r.post_id))`,
    values: [...shown.values, communityId, postId, transaction],
  };
  if (step) {
    insist(service?.interact && session && scope, "verification_unavailable", 503);
    insist(member?.valid !== false, "membership_inactive", 403);
    const confirm = async () => {
      await authority();
      await requireReleasedComments();
      const live = liveSession(context, session, now());
      const guard = member?.guard ?? { sql: "1", values: [] };
      const state = await db.prepare(`SELECT (${visible.sql}) AS visible, (${live.sql}) AS live,
        ${discussion.sql} AS discussionOpen, (${guard.sql}) AS valid`)
        .bind(...visible.values, ...live.values, ...discussion.values, ...guard.values).first();
      insist(state?.visible, "public_song_not_found", 404);
      insist(state.live, "session_required", 401);
      requireDiscussion(state.discussionOpen);
      insist(state.valid, "engagement_conflict", 409);
    };
    if (member?.valid) {
      await confirm();
      insist(!request.signal.aborted && available(service, communityId), "verification_changed", 409);
      return { state: step === "cancel" ? "cancelled" : "complete" };
    }
    // Nobody scans for a comment that has no place now. The limit is checked
    // again when the comment is saved. A saved request goes on to its receipt.
    if (step === "open" && action?.kind === "comment" && "body" in action) {
      const at = now(), live = liveSession(context, session, at), wait = commentWait(communityId, session.account_id, at);
      const guards = [visible, live, discussion,
        ...(action.parentId ? [commentShown(communityId, postId, action.parentId)] : []),
        { sql: "NOT EXISTS (SELECT 1 FROM song_commands WHERE request_id=?)", values: [requestId] }];
      const refused = await db.prepare(`SELECT until FROM (SELECT ${wait.sql} AS until)
        WHERE until IS NOT NULL AND ${guards.map(g => g.sql).join(" AND ")}`)
        .bind(...wait.values, ...guards.flatMap(g => g.values)).first();
      if (refused) throw tooFast(refused.until, at);
    }
    return service.interact(Object.freeze(scope), step, request.signal, confirm);
  }
  const checked = !scope || session?.blocked || member?.valid === false ? { access: "blocked", subject: undefined }
    : member?.valid ? { access: "verified", subject: member.subject, expiresAt: session!.expires_at,
        current: () => available(service!, communityId), readBack: undefined, consumed: undefined }
    : await approval(service, scope, request.signal);
  // Recheck settled authority after verification, before the guarded batch.
  // Removing makes nobody a member and writes nothing under the owner's name. So
  // while a return holds the comments, the signed-in wallet is enough, as for blocking.
  const byWallet = () => held && cleaning && checked.access === "verify";
  const settledOwner = byWallet() || (checked.subject && (action || checked.readBack || member || !voteRead))
    ? await authority() : false;
  const at = now();
  await requireReleasedComments();
  const walletOnly = settledOwner && byWallet();
  const grant = walletOnly ? { access: "verified", subject: undefined, expiresAt: session!.expires_at,
      current: undefined, readBack: undefined, consumed: undefined }
    : checked.subject && (checked.expiresAt <= at || checked.current?.() === false)
      ? { access: "unavailable", subject: undefined } : checked;
  const viewer = session ? { authorId: session.author_id, access: grant.access } : null;
  if (!installed) {
    insist(!write, "verification_unavailable", 503);
    const empty = { communityId, postId, viewer, voteVersion: 0, viewerVote: null, score: 0 };
    if (voteRead) return empty;
    insist(!search, "invalid_cursor");
    return { ...empty, commentCount: 0, comments: [], nextCursor: null };
  }
  const live = session ? liveSession(context, session, at) : { sql: "1", values: [] };
  const unique = {
    sql: `NOT EXISTS (SELECT 1 FROM song_participants WHERE community_id=?
      AND ((account_id=? AND subject_hash<>?) OR (subject_hash=? AND account_id<>?)))`,
    values: [communityId, session?.account_id ?? null, grant.subject ?? null, grant.subject ?? null, session?.account_id ?? null],
  };
  // A legacy verifier can still serve an unconverted installation, but it
  // cannot write around membership policy once the first member has joined.
  const membership = member?.guard ?? (!store && installed.memberships && action
    ? { sql: "NOT EXISTS (SELECT 1 FROM song_memberships WHERE community_id=?)", values: [communityId] }
    : { sql: "1", values: [] });
  const receiptGuard = requestId && grant.subject && member?.receiptGuard
    ? member.receiptGuard(grant.subject, requestId) : membership;
  const state = db.prepare(`SELECT (${visible.sql}) AS visible, (${live.sql}) AS live,
    ${discussion.sql} AS discussionOpen, NOT (${unique.sql} AND ${receiptGuard.sql}) AS conflict`)
    .bind(...visible.values, ...live.values, ...discussion.values, ...unique.values, ...receiptGuard.values);
  insist(!request.signal.aborted, "request_cancelled", 409);
  if (!action || !requestId || !session) {
    const page = voteRead
      ? await readSongVotes(db, communityId, postId, session?.account_id, state)
      : await readThread(db, communityId, postId, session?.account_id, search.slice(8), state);
    if (page.rows && session && viewer?.access === "verified")
      insist(session.expires_at > now(), "session_required", 401);
    if (viewer && page.conflict) viewer.access = "blocked";
    else if (viewer && grant.subject && grant.readBack) {
      insist(!request.signal.aborted, "request_cancelled", 409);
      if (grant.expiresAt <= now() || !grant.current?.()) viewer.access = "unavailable";
      else grant.readBack();
    }
    const noVotes = held ? { score: 0, viewerVote: null, voteVersion: 0 } : {};
    const summary = { communityId, postId, viewer, ...(anonymous && pageApproved && ready ? { participation: true } : {}),
      ...page.summary, ...noVotes };
    if (!page.rows) return summary;
    // An own-only page has no Remove rows even for a controller.
    if (viewer?.access === "verified" && grant.subject && !grant.readBack &&
        (grant.expiresAt <= now() || grant.current?.() === false)) viewer.access = "unavailable";
    const canRemoveOthers = viewer?.access === "verified" && settledOwner;
    const comments = page.rows.map(({ authorId, ...row }) => ({
      ...row, ...noVotes, authorId, moderation: viewer?.access !== "verified" ? null
        : authorId === session?.author_id ? "delete" : canRemoveOthers ? "remove" : null,
    }));
    return { ...summary, ...(viewer?.access === "verified" && { canRemoveOthers }), comments, nextCursor: page.nextCursor };
  }
  insist(grant.access !== "blocked", "membership_inactive", 403);
  insist(grant.access !== "verify", "verification_required", 403);
  // Only a proof, or the owner's wallet while a return holds the comments, has an end.
  insist(grant.expiresAt !== undefined, "verification_unavailable", 503);
  const account = session.account_id, subject = grant.subject;
  const payload = scope!.command!;
  if (!write) {
    // Same grant and snapshot as a replay, without enrolling or executing a command.
    if ("bodyHash" in action) {
      const [status, match] = await db.batch<Record<string, unknown>>([
        state,
        db.prepare(`SELECT cmd.payload_hash AS payloadHash, c.id AS targetId, c.body AS body
          FROM song_commands cmd
          JOIN song_comments c ON c.id=cmd.target_id
          WHERE cmd.request_id=? AND c.community_id=? AND c.post_id=? AND c.account_id=? AND c.parent_id=?
            AND EXISTS (SELECT 1 FROM song_participants WHERE community_id=? AND account_id=? AND subject_hash=?)`)
          .bind(requestId, communityId, postId, account, action.parentId, communityId, account, subject),
      ]);
      const row = status.results[0];
      insist(row.visible, "public_song_not_found", 404);
      insist(row.live && session.expires_at > now(), "session_required", 401);
      requireDiscussion(row.discussionOpen);
      insist(!request.signal.aborted && grant.expiresAt > now() && grant.current?.() !== false,
        "verification_unavailable", 503);
      const found = match.results[0];
      if (row.conflict || !found || typeof found.body !== "string" || typeof found.targetId !== "string" ||
          hashText(found.body) !== action.bodyHash) return {};
      const expected = hashJson([communityId, postId, account, {
        communityId, authorId: session.author_id, requestId, kind: "comment",
        parentId: action.parentId, body: found.body,
      }]);
      if (found.payloadHash !== expected) return {};
      return {
        communityId, postId, authorId: session.author_id, kind: "comment", requestId,
        targetId: found.targetId, parentId: action.parentId, bodyHash: action.bodyHash,
      };
    }
    insist(action.kind === "delete" || action.kind === "remove" || (action.kind === "vote" && action.commentId !== null),
      "invalid_action");
    const [status, match] = await db.batch<Record<string, unknown>>([
      state,
      db.prepare(`SELECT 1 FROM song_commands WHERE request_id=? AND payload_hash=? AND target_id=?
        AND (? OR EXISTS (SELECT 1 FROM song_participants WHERE community_id=? AND account_id=? AND subject_hash=?))`)
        .bind(requestId, payload, action.commentId, walletOnly ? 1 : 0, communityId, account, subject ?? null),
    ]);
    const row = status.results[0];
    insist(row.visible, "public_song_not_found", 404);
    insist(row.live && session.expires_at > now(), "session_required", 401);
    requireDiscussion(row.discussionOpen);
    insist(!request.signal.aborted && grant.expiresAt > now() && grant.current?.() !== false,
      "verification_unavailable", 503);
    if (row.conflict || !match.results.length) return {};
    return {
      communityId, postId, authorId: session.author_id, kind: action.kind, requestId, targetId: action.commentId,
      ...(action.kind === "vote"
        ? { vote: action.choice === 0 ? null : action.choice === 1 ? "up" : "down", version: action.version } : {}),
    };
  }
  if ("bodyHash" in action) throw new CommunityError("invalid_action");
  const attempt = token(), target = action.kind === "comment" ? token() : action.commentId ?? postId;
  const referenced = action.kind === "comment" ? action.parentId : action.commentId;
  const guards = [visible, live, discussion, unique, membership];
  if (referenced) guards.push(commentShown(communityId, postId, referenced, action.kind === "delete" ? account : undefined));
  if (action.kind === "vote") guards.push({
    sql: `coalesce((SELECT version FROM song_votes WHERE community_id=? AND post_id=? AND target_id=? AND account_id=?),0)=?`,
    values: [communityId, postId, target, account, action.version],
  });
  const wait = action.kind === "comment" ? commentWait(communityId, account, at) : undefined;
  // A row only when every other condition holds. A saved receipt comes first.
  const refusal = wait && db.prepare(`SELECT until FROM (SELECT ${wait.sql} AS until)
    WHERE until IS NOT NULL AND ${guards.map(g => g.sql).join(" AND ")}`)
    .bind(...wait.values, ...guards.flatMap(g => g.values));
  if (wait) guards.push({ sql: `${wait.sql} IS NULL`, values: wait.values });
  // Only the attempt that inserted the receipt can mutate. Replays read that
  // same receipt even after the target was removed or the vote was replaced.
  const accepted = "EXISTS (SELECT 1 FROM song_commands WHERE request_id=? AND attempt=?)";
  const effect = action.kind === "vote" ? db.prepare(
    `INSERT INTO song_votes SELECT ?,?,?,?,?,? WHERE ${accepted}
     ON CONFLICT(community_id,post_id,target_id,account_id) DO UPDATE SET choice=excluded.choice, version=excluded.version`
  ).bind(communityId, postId, target, account, action.choice, action.version + 1, requestId, attempt)
  : action.kind === "comment" ? db.prepare(
    `INSERT INTO song_comments(id,community_id,post_id,account_id,parent_id,root_seq,created_at,body)
     SELECT ?,?,?,?,?, (SELECT coalesce(root_seq,seq) FROM song_comments WHERE id=?),?,? WHERE ${accepted}`
  ).bind(target, communityId, postId, account, action.parentId, action.parentId, at, action.body, requestId, attempt)
  : db.prepare(`UPDATE song_comments SET body=NULL WHERE id=? AND ${accepted}`).bind(target, requestId, attempt);
  const enrollment = subject && member?.enroll?.(subject, requestId, attempt);
  const results = await db.batch<Record<string, unknown>>([
    state,
    db.prepare(`INSERT INTO song_commands SELECT ?,?,?,? WHERE ${guards.map(g => g.sql).join(" AND ")}
      ON CONFLICT(request_id) DO NOTHING`).bind(requestId, payload, attempt, target, ...guards.flatMap(g => g.values)),
    ...(subject ? [db.prepare(`INSERT INTO song_participants SELECT ?,?,? WHERE ${accepted} ON CONFLICT DO NOTHING`)
      .bind(communityId, account, subject, requestId, attempt)] : []),
    ...(enrollment ? [enrollment] : []),
    effect,
    ...(refusal ? [refusal] : []),
    db.prepare("SELECT payload_hash,target_id FROM song_commands WHERE request_id=?").bind(requestId),
  ]);
  const status = results[0], receipt = results.at(-1)!;
  insist(status.results[0].visible, "public_song_not_found", 404);
  insist(status.results[0].live, "session_required", 401);
  requireDiscussion(status.results[0].discussionOpen);
  const saved = receipt.results[0];
  insist(!status.results[0].conflict, "engagement_conflict", 409);
  const refused = refusal && results.at(-2)!.results[0];
  if (!saved && refused) throw tooFast(refused.until, at);
  if (!saved && action.kind === "delete") insist(false, "comment_author_required", 403);
  insist(saved?.payload_hash === payload, "engagement_conflict", 409);
  if (enrollment && "consumed" in grant) grant.consumed?.();
  return { requestId, targetId: saved.target_id };
}

function liveSession(context: AuthContext, session: SongSession, at: number) {
  return {
    sql: `EXISTS (SELECT 1 FROM community_sessions s
      JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
      JOIN community_accounts a ON a.account_id=s.account_id
      JOIN application_identity i ON i.id=1 AND i.community_id=s.community_id AND i.community_origin=?
      WHERE s.session_hash=? AND s.community_id=? AND s.community_origin=? AND s.account_id=? AND s.binding_id=?
        AND s.csrf_token=? AND s.expires_at>? AND b.namespace='moss' AND b.network=6343
        AND b.subject=? AND a.author_id=? AND ${isBlocked("s.account_id")}=?)`,
    values: [context.origin, session.session_hash, context.communityId, session.memberScope?.origin ?? context.origin, session.account_id,
      session.binding_id, session.csrf_token, at, session.wallet, session.author_id, session.blocked ? 1 : 0],
  };
}
