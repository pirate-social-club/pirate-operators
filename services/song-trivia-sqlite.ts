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
export interface ConnectionPair { geniusGeneration: number; routerGeneration: number; model: string }
export interface ExecutionQuote extends ConnectionPair {
  inputNanoUsd: number; outputNanoUsd: number; creditCeiling: number; expires: number; day: number;
}
export interface PrivateAuthority {
  owner(post: Binding): string;
  // Both connections belong to this controllerRevision, the current one.
  settings(): ConnectionPair & { dailyCents: number; controllerRevision: string };
  quote(pair: ConnectionPair): ExecutionQuote | undefined;
  now(): number;
  /** Paid calls known outside this ledger. An older ledger has lost some. */
  witness?: {
    sent(id: string): boolean;
    holds(post: string): boolean;
    reserved(day: number): number;
  };
}
interface Intent {
  id: string; request: string; binding: string; owner: string; controller: string | null; digest: string; abandoned: number;
  genius_generation: number; router_generation: number; model: string; daily: number;
  input: number; output: number; expires: number; phase: Phase | null; added: number | null;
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
export function triviaStore(db: DatabaseSync, community: string, policy: () => Policy, authority?: PrivateAuthority) {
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
    CREATE TABLE IF NOT EXISTS trivia_intents(
      id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, binding TEXT NOT NULL REFERENCES trivia_posts(binding),
      owner TEXT NOT NULL, digest TEXT NOT NULL, abandoned INTEGER NOT NULL DEFAULT 0,
      genius_generation INTEGER NOT NULL, router_generation INTEGER NOT NULL,
      model TEXT NOT NULL, daily INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, expires INTEGER NOT NULL,
      controller TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS trivia_for_post ON trivia_intents(binding,abandoned);
    CREATE TABLE IF NOT EXISTS trivia_busy(id TEXT PRIMARY KEY, digest TEXT NOT NULL, scope TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS trivia_links(
      submission TEXT PRIMARY KEY, post TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, controller TEXT NOT NULL, url TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT;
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
  // Requests stored before this column keep NULL, which matches no controller.
  // They cannot run, and an uncertain call of theirs still holds its post.
  const recorded = () => db.prepare("SELECT 1 FROM pragma_table_info('trivia_intents') WHERE name='controller'").get();
  if (!recorded()) write(() => {
    if (!recorded()) db.exec("ALTER TABLE trivia_intents ADD COLUMN controller TEXT");
  });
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
    write(() => registerCurrent(post));
  }
  function position(post: Binding, key: string, fault: "fenced" | "denied") {
    const before = db.prepare("SELECT binding,submission,ordinal,active FROM trivia_posts WHERE community=? AND post=? ORDER BY ordinal DESC LIMIT 1")
      .get(community, post.postId);
    if (before?.binding === key && before.active) return before;
    requireJob(!before || (Number(before.ordinal) < post.order && before.submission === post.submissionId), fault);
    requireJob(!db.prepare(`SELECT 1 FROM trivia_posts WHERE community=? AND
      ((post=? AND revision=?) OR (post<>? AND submission=?))`)
      .get(community, post.postId, post.postRevision, post.postId, post.submissionId), fault === "denied" ? "denied" : "invalid");
    return before;
  }
  function registerCurrent(post: Binding) {
    const key = binding(post), before = position(post, key, "fenced");
    if (before?.binding === key) return;
    if (before?.active) retire(String(before.binding), "supersede");
    db.prepare("INSERT INTO trivia_posts(binding,community,post,revision,submission,ordinal) VALUES(?,?,?,?,?,?)")
      .run(key, community, post.postId, post.postRevision, post.submissionId, post.order);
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
      row.phase === "done" || row.phase === "failed" || row.phase === "uncertain" || row.phase === "lost" ? row.phase : "running";
    return { revision: post.postRevision, receipt: hash(["receipt", row.id ?? row.refused]), state };
  }

  // Private requests have a server-issued intent before admission. The job
  // itself is the only admission receipt. No request lookup mutates this pair.
  function privateOwner(post: Binding, owner: string) {
    requireJob(authority && text(owner) && authority.owner(post) === owner, "denied");
    position(post, binding(post), "denied");
    return authority;
  }
  function findIntent(key: string, id: string) {
    return db.prepare(`SELECT i.*,j.phase,
      CASE WHEN j.binding=i.binding AND j.owner=i.owner AND j.community=? AND j.digest=i.digest THEN j.added END AS added
      FROM trivia_intents i LEFT JOIN trivia_jobs j ON j.id=i.id
      WHERE i.binding=? AND i.id=?`).get(community, key, id) as unknown as Intent | undefined;
  }
  // A different revision can retire work, but it cannot settle an unanswered
  // provider call. Inspect jobs first, including automatic and retired ones.
  function postHold(postId: string, except = "") {
    return db.prepare(`SELECT j.id AS id,j.binding,1 AS admitted
        FROM trivia_posts p JOIN trivia_jobs j ON j.binding=p.binding
        WHERE p.community=? AND p.post=? AND j.id<>? AND ${unresolved}
      UNION ALL
      SELECT i.id,i.binding,0 AS admitted
        FROM trivia_posts p JOIN trivia_intents i ON i.binding=p.binding
        WHERE p.community=? AND p.post=? AND i.id<>? AND i.abandoned=0
          AND NOT EXISTS(SELECT 1 FROM trivia_jobs j WHERE j.id=i.id)
      ORDER BY admitted DESC,id LIMIT 1`)
      .get(community, postId, except, community, postId, except) as { id: string; binding: string; admitted: number } | undefined;
  }
  // Also a call that only the witness remembers.
  const busy = (postId: string, except = "") => !!postHold(postId, except) || !!authority?.witness?.holds(postId);
  function matchingSettings(intent: Intent) {
    requireJob(authority, "denied");
    const pair = authority.settings();
    // An earlier controller's request stays dead even if the community and
    // the same generations come back.
    requireJob(text(pair.controllerRevision) && pair.controllerRevision === intent.controller &&
      pair.geniusGeneration === intent.genius_generation && pair.routerGeneration === intent.router_generation &&
      pair.model === intent.model && pair.dailyCents === intent.daily, "denied");
    return pair;
  }
  function freshQuote(pair: ConnectionPair) {
    requireJob(authority, "denied");
    const now = authority.now(), q = authority.quote(pair);
    requireJob(q && q.geniusGeneration === pair.geniusGeneration && q.routerGeneration === pair.routerGeneration &&
      q.model === pair.model && positive(q.inputNanoUsd) && positive(q.outputNanoUsd) &&
      positive(q.expires) && q.expires > now && q.day === day(now) && positive(q.creditCeiling), "denied");
    return { ...q, now };
  }
  function matchingQuote(intent: Intent, pair: ConnectionPair) {
    const q = freshQuote(pair);
    requireJob(q.inputNanoUsd === intent.input && q.outputNanoUsd === intent.output, "denied");
    return q;
  }
  const holdId = (intent: Intent) => hash(["release", intent.binding, intent.id]);
  function describe(intent: Intent) {
    const state = intent.abandoned ? "abandoned" : intent.phase === null ? "prepared" :
      intent.phase === "stale" ? "stale" :
      intent.phase === "done" || intent.phase === "failed" || intent.phase === "uncertain" || intent.phase === "lost" ? intent.phase : "running";
    return { request: intent.request, state };
  }
  function inspect(post: Binding, owner: string, request?: string) {
    privateOwner(post, owner);
    const key = binding(post);
    const row = current(key);
    requireJob(request === undefined || text(request), "invalid");
    if (request !== undefined) {
      const exact = row && findIntent(key, manualId(request));
      if (!exact && authority?.witness?.sent(manualId(request))) return { request, state: "lost" };
      if (!exact || exact.owner !== owner) return { state: "unconfirmed" };
      const receipt = describe(exact);
      if (receipt.state !== "done") return receipt;
      requireJob(exact.added !== null && Number.isSafeInteger(exact.added) && exact.added >= 0, "corrupt");
      return { ...receipt, added: exact.added };
    }
    const hold = postHold(post.postId);
    if (!hold && authority?.witness?.holds(post.postId)) return { state: "held", hold: undefined };
    if (!hold) return { state: "none", linked: !!row?.snapshot };
    const intent = findIntent(hold.binding, hold.id);
    if (row && intent?.binding === key && intent.owner === owner) return describe(intent);
    return { state: "held", hold: !hold.admitted && intent ? holdId(intent) : undefined };
  }
  function abandon(post: Binding, owner: string, target: { request: string } | { hold: string }) {
    return write(() => {
      privateOwner(post, owner);
      const key = binding(post);
      let intent: Intent | undefined;
      if ("request" in target) {
        intent = current(key) && findIntent(key, manualId(target.request));
        if (!intent || intent.owner !== owner) return { state: "unconfirmed" };
        if (intent.phase !== null) return describe(intent);
      } else {
        const hold = postHold(post.postId);
        if (hold && !hold.admitted) intent = findIntent(hold.binding, hold.id);
        if (!intent || intent.phase !== null || (intent.binding === key && intent.owner === owner) ||
            holdId(intent) !== target.hold) return { state: "unconfirmed" };
      }
      const result = db.prepare(`UPDATE trivia_intents SET abandoned=1 WHERE id=? AND abandoned=0
        AND NOT EXISTS(SELECT 1 FROM trivia_jobs WHERE id=?)`).run(intent.id, intent.id);
      return { state: result.changes || intent.abandoned ? "abandoned" : "unconfirmed" };
    });
  }
  function action(post: Binding, owner: string, url?: string) {
    const reference = url === undefined ? null : songReference(url);
    requireJob(url === undefined || (reference && /^https:\/\//iu.test(url.trim())), "invalid");
    const key = binding(post);
    return { key, reference: reference ?? null, digest: hash([key, owner, reference]) };
  }
  function prepare(post: Binding, owner: string, url?: string) {
    return write(() => prepareRow(post, owner, randomUUID().replaceAll("-", ""), url));
  }
  function prepareRow(post: Binding, owner: string, request: string, url?: string) {
    const gate = privateOwner(post, owner);
    const { key, reference, digest } = action(post, owner, url);
    // A new request must not resolve an existing job as a side effect.
    requireJob(!busy(post.postId), "busy");
    registerCurrent(post);
    requireJob(!!current(key)?.snapshot === !reference, "invalid");
    const pair = gate.settings(), q = freshQuote(pair);
    requireJob(Math.min(pair.dailyCents, q.creditCeiling) > reserved(q.day), "budget");
    requireJob(text(pair.controllerRevision) && positive(pair.geniusGeneration) && positive(pair.routerGeneration) &&
      text(pair.model) && positive(pair.dailyCents), "denied");
    db.prepare(`INSERT INTO trivia_intents(id,request,binding,owner,digest,genius_generation,router_generation,
      model,daily,input,output,expires,controller) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(manualId(request), request, key, owner, digest, pair.geniusGeneration, pair.routerGeneration,
        pair.model, pair.dailyCents, q.inputNanoUsd, q.outputNanoUsd, q.expires, pair.controllerRevision);
    return { state: "prepared", request };
  }
  function prior(post: Binding, owner: string, request: string, url?: string) {
    privateOwner(post, owner);
    const { key, digest } = action(post, owner, url);
    const intent = current(key) && findIntent(key, manualId(request));
    if (!intent || intent.owner !== owner) return { state: "unconfirmed" };
    requireJob(intent.digest === digest, "invalid");
    // This ledger is older than the call. It must not be sent again.
    if (intent.phase === null && authority?.witness?.sent(intent.id)) return { request, state: "lost" };
    if (intent.abandoned || intent.phase !== null) return describe(intent);
  }
  function admit(post: Binding, owner: string, request: string, url?: string) {
    return write(() => admitRow(post, owner, request, url));
  }
  function admitRow(post: Binding, owner: string, request: string, url?: string) {
    const existing = prior(post, owner, request, url);
    if (existing) return existing;
    const { key, digest, reference } = action(post, owner, url);
    const intent = findIntent(key, manualId(request))!;
    requireJob(!busy(post.postId, intent.id), "busy");
    const pair = matchingSettings(intent);
    const q = matchingQuote(intent, pair);
    requireJob(intent.expires > q.now, "denied");
    requireJob(Math.min(pair.dailyCents, q.creditCeiling) > reserved(q.day), "budget");
    requireJob(!!current(key)?.snapshot === !reference, "invalid");
    db.prepare(`INSERT INTO trivia_jobs(id,binding,community,digest,owner,reference,phase,model,input,output)
      VALUES(?,?,?,?,?,?,'queued',?,?,?)`)
      .run(intent.id, key, community, digest, owner, reference, intent.model, intent.input, intent.output);
    db.prepare("UPDATE trivia_posts SET automatic=1 WHERE binding=?").run(key);
    return { state: "running", request };
  }
  // One press on Generate. The browser chose the request, so repeating it after
  // a lost answer finds the first one, whatever became of it.
  function generateRow(post: Binding, owner: string, request: string, url?: string) {
    const known = findRequest(post, owner, request, url);
    if (known) return known;
    prepareRow(post, owner, request, url);
    return admitRow(post, owner, request, url);
  }
  function findRequest(post: Binding, owner: string, request: string, url?: string) {
    const found = prior(post, owner, request, url), id = manualId(request);
    if (found?.state !== "unconfirmed") return found;
    if (authority?.witness?.sent(id)) return { request, state: "lost" };
    // An edited song or another owner does not make the same request a new one.
    requireJob(!db.prepare("SELECT 1 FROM trivia_intents WHERE id=?").get(id), "denied");
  }
  function generate(post: Binding, owner: string, request: string, url?: string) {
    return write(() => generateRow(post, owner, request, url));
  }

  // The form's link waits here for its song. It is used once.
  function keepLink(submission: string, postId: string, owner: string, controller: string, url: string, at: number) {
    requireJob([submission, postId, owner, controller].every(text) && songReference(url) && /^https:\/\//iu.test(url.trim()), "invalid");
    return write(() => {
      requireJob(!db.prepare("SELECT 1 FROM trivia_posts WHERE community=? AND post=?").get(community, postId), "busy");
      db.prepare("INSERT OR REPLACE INTO trivia_links(submission,post,owner,controller,url,at) VALUES(?,?,?,?,?,?)")
        .run(submission, postId, owner, controller, url, at);
      return { state: "kept" };
    });
  }
  const links = () => db.prepare("SELECT * FROM trivia_links ORDER BY rowid").all() as unknown as
    { submission: string; post: string; owner: string; controller: string; url: string; at: number }[];
  const dropLink = (postId: string) => { db.prepare("DELETE FROM trivia_links WHERE post=?").run(postId); };
  // The link goes with the request in one transaction. After a refusal the caller drops it.
  function generateLinked(post: Binding, owner: string, url: string) {
    return write(() => {
      dropLink(post.postId);
      return generateRow(post, owner, randomUUID().replaceAll("-", ""), url);
    });
  }
  function privateQueue() {
    requireJob(authority, "denied");
    return db.prepare(`SELECT j.id FROM trivia_jobs j JOIN trivia_intents i ON i.id=j.id AND i.binding=j.binding
      WHERE j.community=? AND i.abandoned=0 AND phase='queued' ORDER BY j.rowid LIMIT 32`).all(community).map(row => String(row.id));
  }

  function enqueue(post: Binding, owner: string | null, request: string | null, url?: string) {
    const key = binding(post);
    const reference = url === undefined ? null : songReference(url);
    requireJob(url === undefined || (reference && /^https:\/\//iu.test(url.trim())), "invalid");
    requireJob(owner === null ? !!reference : text(owner) && !!request && text(request), "invalid");
    const id = request === null ? hash(["auto", key]) : manualId(request);
    const digest = hash([key, owner, reference]);
    requireJob(!authority, "denied");
    const accepted = write(() => {
      requireJob(!db.prepare("SELECT 1 FROM trivia_intents WHERE id=?").get(id), "denied");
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
      if (postHold(post.postId)) {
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
  function access(row: Job, finishing = false): Policy {
    const post = JSON.parse(row.binding) as Binding;
    requireJob(!postHold(post.postId, row.id), "busy");
    if (authority) {
      requireJob(row.phase === "dispatched" || !authority.witness?.sent(row.id), "denied");
      const intent = findIntent(row.binding, row.id);
      requireJob(intent && !intent.abandoned && row.owner === intent.owner && row.digest === intent.digest, "denied");
      privateOwner(post, intent.owner);
      const pair = matchingSettings(intent);
      if (!finishing) {
        const q = matchingQuote(intent, pair);
        return { genius: true, router: true, ownerId: intent.owner, now: q.now,
          model: pair.model, inputNanoUsd: q.inputNanoUsd, outputNanoUsd: q.outputNanoUsd,
          dailyCents: Math.min(pair.dailyCents, q.creditCeiling) };
      }
      // No later call can result from finishing. Price expiry or rollover
      // must not discard a verified quiz after the last completion.
      return { genius: true, router: true, ownerId: intent.owner, now: authority.now(),
        model: pair.model, inputNanoUsd: row.input, outputNanoUsd: row.output, dailyCents: pair.dailyCents };
    }
    requireJob(!findIntent(row.binding, row.id), "denied");
    const p = policy();
    requireJob(p.genius && p.router && (!row.owner || p.ownerId === row.owner), "denied");
    return p;
  }
  function reserved(bucket = day(policy().now)) {
    const result = db.prepare("SELECT coalesce(sum(amount),0) AS total FROM trivia_jobs WHERE community=? AND day=?")
      .get(community, bucket);
    const total = Math.max(Number(result?.total), authority?.witness?.reserved(bucket) ?? 0);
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
      const row = fence(ticket);
      const p = access(row), bucket = day(p.now);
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
      access(row, true);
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
      try { access(row, true); }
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
  // After recover() at the start of the host. The witness names calls that an older
  // ledger has lost. A whole folder from an older copy lost them in both, so waiting
  // work goes on only within the time of its own quote, and form links never do.
  function restart(sent: Iterable<[string, { day: number; cents: number }]>, now: number) {
    write(() => {
      db.exec("DELETE FROM trivia_links");
      for (const [id, { day, cents }] of sent) {
        const row = db.prepare("SELECT phase FROM trivia_jobs WHERE community=? AND id=?").get(community, id);
        if (row?.phase !== "queued") continue;
        move(job(id), "restored");
        db.prepare("UPDATE trivia_jobs SET day=?,amount=? WHERE id=?").run(day, cents, id);
      }
      for (const { id } of db.prepare(`SELECT id FROM trivia_jobs j WHERE community=? AND phase='queued'
        AND NOT EXISTS(SELECT 1 FROM trivia_intents i WHERE i.id=j.id AND i.expires>?)`).all(community, now))
        move(job(String(id)), "restart");
    });
  }
  const uncertain = () => db.prepare("SELECT id FROM trivia_jobs WHERE community=? AND phase='uncertain'")
    .all(community).map(row => String(row.id));
  /** Ends the hold on the song. The day keeps the whole reservation, and only a new press can pay again. */
  const settle = (id: string) => write(() => { move(job(id), "settle"); });
  function sending(id: string) {
    const row = job(id);
    requireJob(row.phase === "dispatched" && row.day !== null, "fenced");
    return { post: (JSON.parse(row.binding) as Binding).postId, day: row.day, cents: row.amount, calls: row.calls };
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
      case "failed": case "uncertain": case "lost": return { state: "failed", linked };
      default: return { state: "idle", linked };
    }
  }
  return {
    privateRequests: { inspect, abandon, prepare, prior, admit, findRequest, generate, queued: privateQueue },
    links: { keep: keepLink, all: links, drop: dropLink, generate: generateLinked,
      has: (postId: string) => !!db.prepare("SELECT 1 FROM trivia_links WHERE post=?").get(postId) },
    register, recover, restart, uncertain, settle, sending, queued, status, study, reserved: () => reserved(), reservedOn: (bucket: number) => reserved(bucket),
    phase: (id: string) => job(id).phase,
    /** Undefined if an older copy of this ledger does not know the job. */
    known: (id: string) => db.prepare("SELECT phase FROM trivia_jobs WHERE community=? AND id=?").get(community, id)?.phase as Phase | undefined,
    linked: (post: Binding) => !!current(binding(post))?.snapshot,
    withdraw: (post: Binding) => write(() => retire(binding(post), "withdraw")),
    published: (post: Binding, url: string) => enqueue(post, null, null, url),
    manual: (post: Binding, owner: string, request: string, url?: string) => enqueue(post, owner, request, url),
    manualReceipt: (post: Binding, owner: string, request: string) => receipt(post, owner, request),
    pendingManual: (post: Binding, owner: string) => receipt(post, owner, null),
    claim, dispatch, finish, stop, authorize: (ticket: Claim) => { access(fence(ticket)); },
  };
}
