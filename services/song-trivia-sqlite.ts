import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { songReference } from "../packages/community/genius-reference.ts";
import { validTrivia, type VersionedTrivia } from "../packages/community/song-trivia.ts";
import type { TriviaPublication, TriviaStatus } from "../packages/community/trivia-jobs.ts";
import { englishQuiz } from "./song-trivia-generation.ts";
import { requireJob, transition, TriviaFault, type JobEvent, type Phase } from "./song-trivia-machine.ts";
import { englishMaxCents } from "./song-trivia-prompts.ts";
import type { TriviaState } from "./song-trivia-updates.ts";

interface Binding extends TriviaPublication { title: string; artist: string; order: number }
interface Policy {
  genius: boolean; router: boolean; ownerId?: string; dailyCents: number; now: number;
  model: string; inputNanoUsd: number; outputNanoUsd: number;
}
interface Revision {
  binding: string; active: number; sequence: number; snapshot: string | null; automatic: number;
}
interface Job {
  id: string; binding: string; digest: string; owner: string | null; reference: string | null;
  phase: Phase; token: string | null; model: string; input: number; output: number;
  day: number | null; fingerprint: string | null; max_questions: number; amount: number; calls: number; max_calls: number; added: number;
}
export interface Snapshot { next: TriviaState; quiz?: VersionedTrivia }
export interface Claim {
  id: string; token: string; binding: string; model: string; sequence: number;
  post: { title: string; artist: string; postRevision: string; reference: string };
  previous?: Snapshot;
}
interface Quote { fingerprint: string; maxCalls: number; maxQuestions: number }

const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const text = (value: string) => typeof value === "string" && !!value.trim() && value.length <= 1024;
const active = "phase IN ('queued','reading','dispatched')";
// Uncertainty blocks another admission without making the job runnable.
const unresolved = "(" + active + " OR phase='uncertain')";
function day(now: number) {
  requireJob(positive(now), "denied");
  return Math.floor(now / 86_400_000);
}

function decode(row: Revision): Snapshot | undefined {
  if (row.snapshot === null) return;
  try {
    const { next, quiz }: Snapshot = JSON.parse(row.snapshot);
    const post = JSON.parse(row.binding) as Binding;
    requireJob(next.postRevision === post.postRevision && positive(next.songId) && positive(next.sequence) &&
      next.sequence <= row.sequence && Array.isArray(next.items) &&
      [next.hidden, next.absent, next.rejected].every(list => !list || Array.isArray(list)), "corrupt");
    const ids = new Set(next.items.map(item => item.id));
    const omitted = new Set([...(next.absent ?? []), ...(next.hidden ?? [])]);
    const source = (s: TriviaState["items"][number]["source"]) =>
      s.songId === next.songId && positive(s.referentId) && positive(s.annotationId) && /^[a-f0-9]{64}$/u.test(s.contentHash);
    requireJob(ids.size === next.items.length && [...omitted].every(id => ids.has(id)) &&
      next.items.every(item => source(item.source) && text(item.idea) && /^[a-f0-9]{64}$/u.test(item.id)) &&
      (next.rejected ?? []).every(entry => source(entry) && text(entry.reason)), "corrupt");
    const all = next.items.length ? englishQuiz(next.songId, next.items) : undefined;
    const allowed = all?.questions.filter((_, i) => !omitted.has(next.items[i].id));
    if (quiz !== undefined) {
      requireJob(quiz.language === "en" && validTrivia(quiz) && quiz.songId === next.songId &&
        quiz.revision === next.masterRevision && quiz.revision === hash([quiz.songId, quiz.questions]) &&
        quiz.questions.every(q => allowed?.some(item => JSON.stringify(item) === JSON.stringify(q))), "corrupt");
    }
    return { next, quiz };
  } catch { throw new TriviaFault("corrupt"); }
}

// Isolated fixture database only. The caller owns the file and the exclusive
// startup recovery boundary. Opening another handle does not restart a job.
export function triviaStore(db: DatabaseSync, community: string, policy: () => Policy) {
  requireJob(text(community), "invalid");
  db.exec(`
    PRAGMA busy_timeout=500;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA secure_delete=ON;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS trivia_posts(
      binding TEXT PRIMARY KEY, community TEXT NOT NULL, post TEXT NOT NULL,
      revision TEXT NOT NULL, submission TEXT NOT NULL, ordinal INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, automatic INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0, snapshot TEXT,
      UNIQUE(community,post,revision)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS trivia_current ON trivia_posts(community,post) WHERE active=1;
    CREATE TABLE IF NOT EXISTS trivia_jobs(
      id TEXT PRIMARY KEY, binding TEXT NOT NULL REFERENCES trivia_posts(binding),
      community TEXT NOT NULL, digest TEXT NOT NULL, owner TEXT, reference TEXT,
      phase TEXT NOT NULL, token TEXT, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      day INTEGER, amount INTEGER NOT NULL DEFAULT 0 CHECK(amount>=0),
      fingerprint TEXT, max_calls INTEGER, max_questions INTEGER, calls INTEGER NOT NULL DEFAULT 0,
      added INTEGER NOT NULL DEFAULT 0, CHECK(calls>=0 AND calls<=max_calls)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS trivia_unresolved ON trivia_jobs(binding) WHERE ${unresolved};
    CREATE INDEX IF NOT EXISTS trivia_daily ON trivia_jobs(community,day);
    CREATE TABLE IF NOT EXISTS trivia_busy(id TEXT PRIMARY KEY, digest TEXT NOT NULL, scope TEXT NOT NULL) STRICT;
  `);
  function write<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  function binding(post: Binding) {
    const { communityId, postId, postRevision, submissionId, title, artist, order } = post;
    requireJob(communityId === community && positive(order) &&
      [postId, postRevision, submissionId, title, artist].every(text), "invalid");
    return JSON.stringify({ communityId, postId, postRevision, submissionId, title, artist, order });
  }
  function current(key: string) {
    return db.prepare("SELECT * FROM trivia_posts WHERE binding=? AND community=? AND active=1")
      .get(key, community) as unknown as Revision | undefined;
  }
  function job(id: string) {
    const row = db.prepare("SELECT * FROM trivia_jobs WHERE community=? AND id=?").get(community, id);
    requireJob(row, "invalid");
    return row as unknown as Job;
  }
  function move(row: Job, event: JobEvent, count = 0) {
    const phase = transition(row.phase, event);
    const token = phase === "reading" ? randomUUID() : phase === "dispatched" ? row.token : null;
    const reference = phase === "reading" || phase === "queued" ? row.reference : null;
    const changed = db.prepare(`UPDATE trivia_jobs SET phase=?,token=?,reference=?,added=?
      WHERE id=? AND phase=? AND token IS ? AND binding=?`)
      .run(phase, token, reference, count, row.id, row.phase, row.token, row.binding);
    requireJob(changed.changes === 1, "fenced");
    return token;
  }
  function retire(key: string, event: "withdraw" | "supersede") {
    requireJob(current(key), "fenced");
    const live = db.prepare("SELECT id FROM trivia_jobs WHERE binding=? AND " + active).get(key);
    if (live) move(job(String(live.id)), event);
    db.prepare("UPDATE trivia_posts SET active=0,snapshot=NULL WHERE binding=?").run(key);
  }
  function register(post: Binding) {
    write(() => {
      const key = binding(post);
      if (current(key)) return;
      const before = db.prepare("SELECT * FROM trivia_posts WHERE community=? AND post=? ORDER BY ordinal DESC LIMIT 1")
        .get(community, post.postId);
      requireJob(!before || Number(before.ordinal) < post.order, "fenced");
      requireJob(!db.prepare(`SELECT 1 FROM trivia_posts WHERE community=? AND
        ((post=? AND revision=?) OR (post<>? AND submission=?))`)
        .get(community, post.postId, post.postRevision, post.postId, post.submissionId), "invalid");
      if (before?.active) retire(String(before.binding), "supersede");
      db.prepare("INSERT INTO trivia_posts(binding,community,post,revision,submission,ordinal) VALUES(?,?,?,?,?,?)")
        .run(key, community, post.postId, post.postRevision, post.submissionId, post.order);
    });
  }
  const manualId = (request: string) => hash(["manual", community, request]);
  // One snapshot checks the current revision and owner-scoped result. A lost
  // connection may prevent new work, but cannot erase an admitted receipt.
  function receipt(post: Binding, owner: string, request: string | null) {
    const key = binding(post);
    requireJob(text(owner) && policy().ownerId === owner, "denied");
    requireJob(request === null || text(request), "invalid");
    const id = request === null ? null : manualId(request);
    const row = db.prepare(`SELECT j.id, j.phase, b.id AS refused
      FROM trivia_posts p
      LEFT JOIN trivia_jobs j ON j.binding=p.binding AND j.owner=?
        AND (j.id=? OR (? IS NULL AND ${unresolved}))
      LEFT JOIN trivia_busy b ON b.id=? AND b.scope=?
      WHERE p.binding=? AND p.active=1`)
      .get(owner, id, id, id, hash([key, owner]), key);
    requireJob(row, "denied");
    if (!row.id && !row.refused) return;
    const state = row.refused ? "refused" :
      row.phase === "done" || row.phase === "failed" || row.phase === "uncertain" ? row.phase : "running";
    return { revision: post.postRevision, receipt: hash(["receipt", row.id ?? row.refused]), state };
  }

  function enqueue(post: Binding, owner: string | null, request: string | null, url?: string) {
    const key = binding(post);
    const reference = url === undefined ? null : songReference(url);
    requireJob(url === undefined || (reference && /^https:\/\//iu.test(url.trim())), "invalid");
    requireJob(owner === null ? !!reference : text(owner) && !!request && text(request), "invalid");
    const id = request === null ? hash(["auto", key]) : manualId(request);
    const digest = hash([key, owner, reference]);
    const accepted = write(() => {
      const row = current(key), p = policy();
      requireJob(row && p.genius && p.router && (!owner || p.ownerId === owner), "denied");
      const prior = db.prepare("SELECT digest FROM trivia_jobs WHERE id=?").get(id);
      if (prior) {
        requireJob(prior.digest === digest, "invalid");
        return true;
      }
      const refused = db.prepare("SELECT digest FROM trivia_busy WHERE id=?").get(id);
      if (refused) throw new TriviaFault(refused.digest === digest ? "busy" : "invalid");
      requireJob(text(p.model) && positive(p.inputNanoUsd) && positive(p.outputNanoUsd) &&
        Number.isSafeInteger(p.dailyCents) && p.dailyCents >= 0, "invalid");
      requireJob((owner !== null || !row.automatic) && (reference ? !row.snapshot : !!row.snapshot), "invalid");
      if (db.prepare("SELECT 1 FROM trivia_jobs WHERE binding=? AND " + unresolved).get(key)) {
        if (owner) db.prepare("INSERT INTO trivia_busy VALUES(?,?,?)").run(id, digest, hash([key, owner]));
        return false;
      }
      db.prepare(`INSERT INTO trivia_jobs(id,binding,community,digest,owner,reference,phase,model,input,output)
        VALUES(?,?,?,?,?,?,'queued',?,?,?)`)
        .run(id, key, community, digest, owner, reference ?? null, p.model, p.inputNanoUsd, p.outputNanoUsd);
      db.prepare("UPDATE trivia_posts SET automatic=1 WHERE binding=?").run(key);
      return true;
    });
    requireJob(accepted, "busy");
    return id;
  }

  function claim(id: string): Claim | undefined {
    const claimed = write(() => {
      const row = job(id);
      if (row.phase !== "queued") return;
      const revision = current(row.binding);
      requireJob(revision && Number.isSafeInteger(revision.sequence + 2), "fenced");
      const token = move(row, "claim")!;
      let previous: Snapshot | undefined;
      try { previous = decode(revision); }
      catch {
        // Commit the refusal before reporting it. Never erase damaged state
        // or silently treat the post as eligible for another first attempt.
        move(job(id), "fail");
        return new TriviaFault("corrupt");
      }
      const reference = previous ? String(previous.next.songId) : row.reference;
      if (!reference) {
        move(job(id), "fail");
        return new TriviaFault("corrupt");
      }
      db.prepare("UPDATE trivia_posts SET sequence=sequence+2 WHERE binding=?").run(row.binding);
      const { title, artist, postRevision } = JSON.parse(row.binding) as Binding;
      return { id, token, binding: row.binding, model: row.model, previous, sequence: revision.sequence + 1,
        post: { title, artist, postRevision, reference } };
    });
    if (claimed instanceof TriviaFault) throw claimed;
    return claimed;
  }
  function fence(ticket: Claim) {
    const row = job(ticket.id);
    requireJob(row.token === ticket.token && row.binding === ticket.binding && current(row.binding), "fenced");
    return row;
  }
  function access(row: Job) {
    const p = policy();
    requireJob(p.genius && p.router && (!row.owner || p.ownerId === row.owner), "denied");
    return p;
  }
  function reserved(bucket = day(policy().now)) {
    const result = db.prepare("SELECT coalesce(sum(amount),0) AS total FROM trivia_jobs WHERE community=? AND day=?")
      .get(community, bucket);
    const total = Number(result?.total);
    requireJob(Number.isSafeInteger(total) && total >= 0, "corrupt");
    return total;
  }
  function save(key: string, snapshot?: Snapshot) {
    if (!snapshot) return;
    const row = current(key);
    requireJob(row, "fenced");
    const value = JSON.stringify(snapshot);
    decode({ ...row, snapshot: value });
    db.prepare("UPDATE trivia_posts SET snapshot=? WHERE binding=? AND active=1").run(value, key);
  }
  function dispatch(ticket: Claim, quote: Quote, checked?: Snapshot) {
    write(() => {
      const row = fence(ticket), p = access(row), bucket = day(p.now);
      requireJob(p.model === row.model && p.inputNanoUsd === row.input && p.outputNanoUsd === row.output, "denied");
      const total = reserved(bucket);
      requireJob(Number.isSafeInteger(p.dailyCents) && p.dailyCents >= total, "budget");
      if (row.phase === "reading") {
        requireJob(/^[a-f0-9]{64}$/u.test(quote.fingerprint), "invalid");
        let cents: number;
        try { cents = englishMaxCents(row.input, row.output, quote); }
        catch { throw new TriviaFault("invalid"); }
        requireJob(positive(cents) && cents <= p.dailyCents - total, "budget");
        save(row.binding, checked);
        move(row, "reserve");
        db.prepare(`UPDATE trivia_jobs SET day=?,amount=?,fingerprint=?,max_calls=?,max_questions=?,calls=1
          WHERE id=?`).run(bucket, cents, quote.fingerprint, quote.maxCalls, quote.maxQuestions, row.id);
      } else {
        requireJob(row.fingerprint === quote.fingerprint && row.max_calls === quote.maxCalls &&
          row.max_questions === quote.maxQuestions, "fenced");
        requireJob(row.day === bucket && row.calls < row.max_calls, "budget");
        move(row, "call");
        db.prepare("UPDATE trivia_jobs SET calls=calls+1 WHERE id=?").run(row.id);
      }
    });
  }
  function finish(ticket: Claim, snapshot?: Snapshot, count = 0) {
    write(() => {
      const row = fence(ticket);
      access(row);
      move(row, count ? "added" : "unchanged", count);
      save(row.binding, snapshot);
    });
  }
  function stop(ticket: Claim, checked?: Snapshot) {
    write(() => {
      const row = fence(ticket);
      move(row, "fail");
      if (row.phase !== "reading" || !checked) return;
      // Withdrawing support remains safe on access loss. Revealing a
      // previously suppressed item requires a currently authorized scan.
      try { access(row); }
      catch {
        const visible = new Set(ticket.previous?.quiz?.questions.map(q => q.id));
        if (checked.quiz?.questions.some(q => !visible.has(q.id))) checked = { next: checked.next };
      }
      save(row.binding, checked);
    });
  }
  function recover() {
    write(() => {
      const interrupted = db.prepare("SELECT id FROM trivia_jobs WHERE community=? AND phase IN ('reading','dispatched')");
      for (const { id } of interrupted.all(community)) {
        const row = job(String(id));
        move(row, current(row.binding) ? "recover" : "supersede");
      }
    });
  }
  // Recovery callers need no in-memory copy of the previous queue.
  // Duplicate wakeups from two readers are resolved by the claim transaction.
  function queued(limit = 32) {
    requireJob(positive(limit) && limit <= 100, "invalid");
    return db.prepare("SELECT id FROM trivia_jobs WHERE community=? AND phase='queued' ORDER BY rowid LIMIT ?")
      .all(community, limit).map(row => String(row.id));
  }
  function study(post: Binding) {
    const revision = current(binding(post));
    if (!revision) return;
    try { return decode(revision)?.quiz; }
    catch { return; }
  }
  function status(post: Binding): TriviaStatus {
    const key = binding(post);
    const row = db.prepare(`SELECT p.snapshot IS NOT NULL AS linked,j.phase,j.added FROM trivia_posts p
      LEFT JOIN trivia_jobs j ON j.binding=p.binding WHERE p.binding=? AND p.active=1 ORDER BY j.rowid DESC LIMIT 1`).get(key);
    const linked = !!row?.linked;
    switch (row?.phase) {
      case "queued": case "reading": case "dispatched": return { state: "running", linked };
      case "done": return row.added ? { state: "added", count: Number(row.added), linked } : { state: "unchanged", linked };
      case "failed": case "uncertain": return { state: "failed", linked };
      default: return { state: "idle", linked };
    }
  }
  return {
    register, recover, queued, status, study, reserved: () => reserved(), phase: (id: string) => job(id).phase,
    withdraw: (post: Binding) => write(() => retire(binding(post), "withdraw")),
    published: (post: Binding, url: string) => enqueue(post, null, null, url),
    manual: (post: Binding, owner: string, request: string, url?: string) => enqueue(post, owner, request, url),
    manualReceipt: (post: Binding, owner: string, request: string) => receipt(post, owner, request),
    pendingManual: (post: Binding, owner: string) => receipt(post, owner, null),
    claim, dispatch, finish, stop, authorize: (ticket: Claim) => { access(fence(ticket)); },
  };
}
