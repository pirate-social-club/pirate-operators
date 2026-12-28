/** Take Telegram at the same moment as the other stores. A lost replay
 * receipt makes reconnect unsafe, but must not cost the rest of the copy. */
import assert from "node:assert/strict";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { savedTelegramState } from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { canonical, digest } from "../../packages/protocol/index.ts";
import { actorKey, sameActor, TELEGRAM_HISTORY_MS, TELEGRAM_OPEN_MS,
  trialDebitKey, validateActor, validateScope, type BotRegistration, type TelegramTrialDebit } from "../../packages/telegram/contracts.ts";
import { telegramGrade } from "../../packages/telegram/grading.ts";
import { isTerminalOutboxRow, type TelegramOutbound } from "../../packages/telegram/messages.ts";
import type { TelegramTrialRecord } from "../../packages/telegram/study-contracts.ts";
import type { UpdateReceipt } from "../../packages/telegram/updates.ts";
import type { TelegramStudySession, TelegramStudyWork } from "../../packages/telegram/work.ts";
import { BACKEND, ISSUER_PUBLIC } from "./community-copy-checks.ts";
import { databaseWhole } from "./community-copy-format.ts";
import { canonicalDigest, verifyRecord, type SignedRecord } from "./installed-records.ts";
import type { Web2HostIssuerPublic } from "./web2-host-issuer.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export const TELEGRAM_STATE = "state/wizard/telegram-bot/state.json";
const ROOT = "state/data/telegram";
const RECEIPT_MS = 7 * 86_400_000;
type Saved = ReturnType<typeof savedTelegramState>;
interface Source { name: string; path: string }
interface Store extends Source { target: string; db?: DatabaseSync; heldAt?: number; copiedAt?: number }
interface Output {
  installation?: { installationId: string; durableScope: string; config: { communityId: string }; problems: { object: string }[] };
  backend?: Buffer;
  issuer?: Web2HostIssuerPublic;
  currentDigest?: string;
  file(name: string, path: string): Promise<void>;
  bytes(name: string, body: Buffer): Promise<void>;
}
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

// The Wizard replaces this file atomically. Read it on both sides of the
// snapshot, never following a link, even if the scan saw an ordinary file.
function readState(path: string, selected: boolean) {
  try {
    assert(realpathSync(path) === path && selected);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd);
      assert(info.isFile() && info.size <= 65536);
      return readFileSync(fd);
    } finally { closeSync(fd); }
  } catch (error) { return absent(error) ? undefined : null; }
}

// Validate the generation references before return or Wizard startup can
// iterate them, including the old single-cleanup format.
function checkState(saved: Saved) {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  const registration = (entry: { generation: number; botId: string }) =>
    entry && positive(entry.generation) && typeof entry.botId === "string" && /^[0-9]{5,20}$/.test(entry.botId);
  const cleanup = (entry: NonNullable<Saved["pendingCleanup"]>) =>
    registration(entry) && (entry.custodyMissing === undefined || typeof entry.custodyMissing === "boolean");
  assert(saved.pendingCleanup === undefined || cleanup(saved.pendingCleanup));
  assert(saved.pendingCleanups === undefined || Array.isArray(saved.pendingCleanups) && saved.pendingCleanups.every(cleanup));
  const backups = saved.sameBotBackupGenerations;
  assert(backups === undefined || Array.isArray(backups) && backups.every(positive));
  assert(saved.lastAllocatedGeneration === undefined ||
    Number.isSafeInteger(saved.lastAllocatedGeneration) && saved.lastAllocatedGeneration >= saved.generation);
  assert(saved.lastActive === undefined || saved.state === "disconnected" &&
    registration(saved.lastActive) && saved.lastActive.generation <= saved.generation);
  assert(saved.pendingCandidate === undefined || registration(saved.pendingCandidate) &&
    saved.pendingCandidate.generation > saved.generation);
  assert(saved.journalHold === undefined || saved.journalHold === true);
  assert(saved.stepSkipped === undefined || saved.stepSkipped === true);
  assert(saved.polling === undefined || ["connected", "conflict", "declined"].includes(saved.polling));
}

function checkSnapshot(before: Buffer | null | undefined, saved: Saved | undefined) {
  if (!before || !saved) {
    assert(before === undefined && saved === undefined);
    return;
  }
  const previous = savedTelegramState(before.toString("utf8"));
  checkState(previous);
  // A polling conflict can come and go without accepting an update. Never
  // ignore the offset, a transport switch, or any change of registration.
  if (previous.polling && saved.polling) previous.polling = saved.polling;
  assert.deepEqual(previous, saved);
}

function selection({ backend, issuer, currentDigest, installation }: Output) {
  assert(backend && issuer);
  const { bindingPolicy } = JSON.parse(backend.toString("utf8")) as { bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> };
  const policy = verifyRecord(bindingPolicy, issuer.trust);
  if (installation) assert(policy.installationId === installation.installationId);
  if (currentDigest !== undefined) assert(canonicalDigest(policy) === currentDigest);
  return policy.telegram;
}

// Both resume and closed history expiry need the original debit. Token
// rotation moves it with the job, while the trial keeps its original actor.
function checkReceipt(trial: TelegramTrialRecord, job: TelegramStudyWork, debit: TelegramTrialDebit | undefined) {
  assert(debit && sameActor(debit.actor, job.actor) && debit.lessonId === trial.id &&
    Number.isSafeInteger(debit.day) && debit.day === job.reservedDay);
  assert(job.actor.chatId === trial.actor.chatId && job.reservation?.started === true);
  const { resolution } = job;
  assert(resolution?.state === "succeeded" && typeof resolution.evidenceDigest === "string" &&
    /^0x[0-9a-f]{64}$/.test(resolution.evidenceDigest));
  if (job.state === "settling") {
    const { keyGeneration } = job.reservation;
    assert(typeof keyGeneration === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(keyGeneration));
    assert(typeof job.audioDigest === "string" && /^0x[0-9a-f]{64}$/.test(job.audioDigest));
    assert(Number.isSafeInteger(job.retry) && job.retry >= 0);
  }
  // Use the same projection as the speech reader, without scrubbing legacy rows.
  const grade = telegramGrade(job.grade);
  assert(grade);
  return grade;
}

// Only an active lesson can still apply the grade to its current prompt.
function checkAnswer(trial: TelegramTrialRecord, session: TelegramStudySession, job: TelegramStudyWork,
  debit: TelegramTrialDebit | undefined, now: number) {
  const grade = checkReceipt(trial, job, debit);
  const { state } = trial, { acceptedAt, finishedAt } = job;
  assert(state.currentAttemptId === job.id && state.currentIndex !== null);
  assert(grade.correct === (grade.matchKind !== "none") &&
    grade.policyRevision === trial.policy && job.policy === trial.policy);
  assert(job.grant === null && !job.retryOnRefusal && job.submissionStarted === true && job.failure === null);
  assert(Number.isSafeInteger(state.startedAt) && Number.isSafeInteger(acceptedAt) && acceptedAt >= state.startedAt &&
    finishedAt !== null && Number.isSafeInteger(finishedAt) && finishedAt >= acceptedAt &&
    finishedAt <= now && finishedAt < state.startedAt + TELEGRAM_OPEN_MS);
  const line = state.items[state.currentIndex].line, presentation = state.presentationCount + 1, take = state.takeNumber;
  const key = digest([trial.id, trial.revision, line.lineId, presentation, take]);
  const prompt = canonical({ key, line, presentation, take });
  assert(session.view.songKey === trial.songKey && canonical(session.view.prompt) === prompt &&
    job.songKey === trial.songKey && job.promptKey === key && job.presentation === presentation && job.take === take &&
    canonical(job.expected) === prompt && canonical(job.line) === canonical(line));
}

// Voice outcomes carry a job ID. Neither the job's acceptance time nor its
// generation-dependent ID can establish the original receipt on a legacy row.
function voiceReceipt({ actor, updateReceipt, acceptedAt }: TelegramStudyWork) {
  assert(updateReceipt);
  const { updateId, createdAt } = updateReceipt;
  assert(Number.isSafeInteger(updateId) && updateId >= 0);
  assert(Number.isSafeInteger(createdAt) && createdAt > 0 && Number.isSafeInteger(acceptedAt) && createdAt <= acceptedAt);
  return { key: `update:${actor.communityId}:${actor.botId}:${updateId}`, createdAt };
}

// A cleanup wake can recreate the table without the bot. Never initialize or
// reconcile a snapshot to make it pass. Check all rows, including later pages.
function registration(db: DatabaseSync, communityId: string, snapshotAt: number) {
  assert(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='telegram_journal'").get());
  assert(!db.prepare(`SELECT 1 FROM telegram_journal WHERE typeof(key)!='text' OR key=''
    OR typeof(value)!='text' OR NOT json_valid(value) LIMIT 1`).get());
  const lookup = db.prepare("SELECT value FROM telegram_journal WHERE key=?");
  function read(key: string) {
    const value = lookup.get(key)?.value;
    return typeof value === "string" ? JSON.parse(value) : undefined;
  }
  // Cleanup may leave just the counters. Count retained slots instead of
  // walking a potentially damaged sequence up to its claimed allocation.
  const queues = new Map<string, { head: number; allocated: number; retained: number }>();
  function queue(owner: string) {
    const existing = queues.get(owner);
    if (existing) return existing;
    assert(/^0x[0-9a-f]{64}$/.test(owner));
    const allocated = read("outbox-sequence:" + owner), saved = read("outbox-head:" + owner);
    const head = saved === undefined ? 1 : saved;
    assert(Number.isSafeInteger(allocated) && allocated > 0 && Number.isSafeInteger(allocated + 1));
    assert(Number.isSafeInteger(head) && head > 0 && head <= allocated + 1);
    const entry = { head, allocated, retained: 0 };
    queues.set(owner, entry);
    return entry;
  }
  // telegram-cleanup retires finished receipts after seven days, even if
  // their deliveries are still waiting. The effect index lives with its row.
  const now = Date.now(), retainedAfter = snapshotAt - RECEIPT_MS;
  let bot: BotRegistration | undefined, lineage = false;
  for (const { key, value } of db.prepare(`SELECT key,value FROM telegram_journal
    WHERE key GLOB 'bot:*' OR key GLOB 'bot-lineage:*' OR key GLOB 'update:*'
       OR key GLOB 'update-ready:*' OR key GLOB 'outbox-effect:*'
       OR key GLOB 'outbox:*' OR key GLOB 'outbox-sequence:*' OR key GLOB 'outbox-head:*' OR key GLOB 'delivered:*'
       OR key GLOB 'active-session:*' OR key GLOB 'lesson-pending:*'
       OR key GLOB 'session:*' OR key GLOB 'trial:*' OR key GLOB 'speech-job:*'`).iterate()) {
    assert(typeof key === "string" && typeof value === "string");
    const row = JSON.parse(value);
    if (key.startsWith("bot:")) {
      assert(!bot && key === "bot:" + communityId && validateScope(row).communityId === communityId);
      assert(typeof row.botId === "string" && typeof row.enabled === "boolean");
      bot = row;
    } else if (key.startsWith("bot-lineage:")) {
      assert(key === "bot-lineage:" + communityId && Number.isSafeInteger(row.incarnation) && row.incarnation >= 0);
      assert(Number.isSafeInteger(row.replacedAt) && row.replacedAt >= 0);
      lineage = true;
    } else if (key.startsWith("update:")) {
      const { update, fingerprint, state, createdAt } = row as UpdateReceipt;
      assert(validateActor(update.actor).communityId === communityId);
      assert(Number.isSafeInteger(update.id) && update.id >= 0 && Number.isSafeInteger(createdAt));
      assert(key === `update:${communityId}:${update.actor.botId}:${update.id}`);
      // Terminal voice receipts deliberately no longer contain the original input.
      assert(typeof fingerprint === "string" && /^0x[0-9a-f]{64}$/.test(fingerprint));
      assert(["queued", "processing", "complete", "failed"].includes(state));
      if (state === "queued" || state === "processing") assert(read("update-ready:" + key) === key);
    } else if (key.startsWith("update-ready:")) {
      assert(typeof row === "string" && row.startsWith("update:") && key === "update-ready:" + row);
      const receipt = read(row);
      assert(receipt?.state === "queued" || receipt?.state === "processing");
    } else if (key.startsWith("outbox-effect:")) {
      assert(typeof row === "string" && row.startsWith("outbox:"));
      const target = read(row) as TelegramOutbound | undefined;
      assert(target && key === "outbox-effect:" + digest([actorKey(target.actor), target.effectId]));
    } else if (key.startsWith("outbox-sequence:") || key.startsWith("outbox-head:")) {
      queue(key.slice(key.indexOf(":") + 1));
    } else if (key.startsWith("delivered:")) {
      const [, owner, ...parts] = key.split(":"), effect = parts.join(":");
      assert(Number.isSafeInteger(row) && row > 0);
      const index = read("outbox-effect:" + digest([owner, effect]));
      assert(typeof index === "string" && index.startsWith("outbox:"));
      const target = read(index) as TelegramOutbound | undefined;
      assert(target?.state === "sent" && target.messageId === row && target.effectId === effect && actorKey(target.actor) === owner);
    } else if (key.startsWith("active-session:")) {
      assert(typeof row === "string" && read(`session:${key.slice("active-session:".length)}:${row}`)?.view.id === row);
    } else if (key.startsWith("lesson-pending:")) {
      // An applied job can still be the last pending entry for this lesson.
      assert(typeof row === "string" && row.length > 0);
      const job = read("speech-job:" + row);
      assert(job?.id === row && (job.mode === "trial" || job.mode === "linked"));
      const lesson = `${actorKey(job.actor)}:${job.lessonId}`, session = read("session:" + lesson);
      assert(key === "lesson-pending:" + lesson && session?.mode === job.mode);
      if (job.mode === "trial" && job.state !== "applied" && job.state !== "cancelled") {
        const trial = read("trial:" + lesson), returned = read("return-assessed:" + row);
        if (trial.state.status === "active") {
          // Return inserts a missing marker but cannot replace a conflicting one.
          const outcome = job.state === "assessed" || job.state === "settling" && job.resolution?.state === "succeeded";
          if (returned !== undefined) assert(outcome && returned === "trial:" + lesson);
          if (outcome) checkAnswer(trial, session, job, read(trialDebitKey(row)), now);
        } else if (trial.closedReceiptAttemptId !== undefined || job.state === "settling" && returned !== undefined) {
          // /stop and timeout leave the receipt pending without a current prompt.
          assert(trial.state.status === "abandoned" && trial.closedReceiptAttemptId === row && job.state === "settling");
          assert(returned === "trial:" + lesson && read("job-ready:" + row) === undefined);
          checkReceipt(trial, job, read(trialDebitKey(row)));
        }
      }
    } else if (key.startsWith("trial:") && row.historyDeletedAt !== null) {
      // Retention replaces a closed lesson with exactly these four fields.
      assert(Object.keys(row).length === 4 && row.communityId === communityId &&
        Number.isSafeInteger(row.historyDeletedAt) && row.historyDeletedAt > 0 &&
        typeof row.actorHash === "string" && /^0x[0-9a-f]{64}$/.test(row.actorHash) &&
        typeof row.id === "string" && /^trial_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.id) &&
        key === `trial:${row.actorHash}:${row.id}`);
    } else {
      const actor = validateActor(row.actor);
      assert(actor.communityId === communityId);
      if (key.startsWith("outbox:")) {
        const delivery = row as TelegramOutbound, owner = actorKey(actor);
        assert(Number.isSafeInteger(delivery.sequence) && delivery.sequence > 0);
        assert(key === `outbox:${owner}:${String(delivery.sequence).padStart(16, "0")}`);
        assert(typeof delivery.effectId === "string" && delivery.effectId.length > 0);
        assert(["pending", "sending", "unknown", "sent", "cancelled"].includes(delivery.state));
        assert(delivery.unrecoverable === undefined || typeof delivery.unrecoverable === "boolean");
        assert(read("outbox-effect:" + digest([owner, delivery.effectId])) === key);
        const range = queue(owner);
        assert(delivery.sequence <= range.allocated);
        if (delivery.sequence < range.head) assert(isTerminalOutboxRow(delivery));
        else range.retained++;
        if (delivery.state === "sent") assert(Number.isSafeInteger(delivery.messageId) &&
          read(`delivered:${owner}:${delivery.effectId}`) === delivery.messageId);
        if (delivery.effectId.startsWith("update:")) {
          // Secondary effects (for example :0:unsent) share the original receipt.
          const prefix = `update:${communityId}:${actor.botId}:`;
          const id = delivery.effectId.slice(prefix.length).split(":")[0];
          assert(delivery.effectId.startsWith(prefix + id + ":") && /^(0|[1-9][0-9]*)$/.test(id) &&
            Number.isSafeInteger(Number(id)));
          const receipt = read(prefix + id) as UpdateReceipt | undefined;
          // Retry and rotation move the schedule. Only the original receipt
          // can supply a missing timestamp on a legacy delivery.
          const createdAt = delivery.receiptCreatedAt;
          if (createdAt !== undefined) assert(Number.isSafeInteger(createdAt) && createdAt > 0);
          if (receipt) {
            assert(actorKey(receipt.update.actor) === owner);
            assert(createdAt === undefined || createdAt === receipt.createdAt);
          } else assert(createdAt !== undefined && createdAt <= retainedAfter);
        }
      } else if (key.startsWith("speech-job:")) {
        assert(key === "speech-job:" + row.id && typeof row.lessonId === "string" && typeof row.state === "string");
        const original = voiceReceipt(row), receipt = read(original.key) as UpdateReceipt | undefined;
        if (receipt) assert(sameActor(receipt.update.actor, actor) && receipt.createdAt === original.createdAt);
        else assert(original.createdAt <= retainedAfter);
        // Private history expiry finds guest answers only through this index.
        if (row.mode === "trial") assert(read(`lesson-job:${actorKey(actor)}:${row.lessonId}:${row.id}`) === row.id);
      } else {
        const trial = key.startsWith("trial:"), id = trial ? row.id : row.view.id, owner = actorKey(actor);
        assert(typeof id === "string" && id.length > 0 && key === `${trial ? "trial" : "session"}:${owner}:${id}`);
        if (trial) {
          assert(read(`session:${owner}:${id}`)?.mode === "trial");
          const closed = row.closedReceiptAttemptId;
          if (closed !== undefined) assert(row.state.status === "abandoned" && typeof closed === "string" &&
            read(`lesson-pending:${owner}:${id}`) === closed);
          if (row.state.status === "active") {
            assert(read("active-session:" + owner) === id);
            const attempt = row.state.currentAttemptId;
            if (attempt !== null) assert(typeof attempt === "string" && read(`lesson-pending:${owner}:${id}`) === attempt);
          } else if (row.state.status === "completed" && now <= row.state.completedAt + TELEGRAM_HISTORY_MS) {
            // /history needs a current session. A later lesson can own it.
            assert(read("active-session:" + owner) !== undefined);
          }
        } else if (row.mode === "trial") {
          assert(read(`trial:${owner}:${id}`)?.historyDeletedAt === null);
        }
      }
    }
  }
  // Validated primary keys are unique. Only slots below the head may be absent.
  for (const { head, allocated, retained } of queues.values()) assert(retained === allocated - head + 1);
  if (!bot) assert(!db.prepare("SELECT 1 FROM telegram_journal LIMIT 1").get());
  else assert(lineage);
  return bot;
}

function continuity(output: Output, saved: Saved | undefined, stores: Store[]) {
  assert(!saved?.journalHold);
  const policy = selection(output);
  const direct = policy?.enabled && policy.mode !== "wizard-managed" ? policy : undefined;
  if (policy?.enabled && !direct) {
    assert(saved);
    // A declined first webhook spends an allocation without activating a bot.
    if (saved.generation === 0) assert(saved.state === "disconnected" && saved.stepSkipped && !saved.pendingCandidate &&
      !saved.botId && saved.connectedAt === undefined && !saved.pendingCleanup && !saved.pendingCleanups?.length &&
      !saved.sameBotBackupGenerations?.length);
  }
  // A disconnected Wizard keeps its last generation. A skipped first setup
  // has none. The signed policy itself names a statically configured bot.
  const required = !!direct || !!saved && (saved.state !== "disconnected" ||
    saved.lastActive !== undefined || saved.disconnectedAt !== undefined || saved.generation > 0 && (policy?.enabled || saved.lastAllocatedGeneration !== undefined));
  if (!stores.length) return !required;
  assert(output.installation);
  const { durableScope, config } = output.installation;
  const folder = ROOT + "/telegram-signup-free-v1-" + durableScope + "/";
  // workerd makes one alarm index per namespace when it starts, before any bot
  // is used. It must be whole, but it can never stand in for the journal.
  const index = stores.find(store => store.name === folder + "metadata.sqlite");
  assert(!index || index.copiedAt !== undefined);
  const journals = stores.filter(store => store !== index);
  if (!journals.length) return !required;
  assert(journals.length === 1);
  const [store] = journals;
  assert(store.name.startsWith(folder) && /^[0-9a-f]{64}\.sqlite$/.test(store.name.slice(folder.length)));
  assert(store.copiedAt !== undefined);
  const db = new DatabaseSync(store.target, { readOnly: true });
  try {
    const bot = registration(db, config.communityId, store.copiedAt);
    if (!bot) return !required;
    const expected = direct ?? saved?.lastActive ?? saved;
    assert(expected && expected.generation === bot.generation);
    if (direct || saved?.lastActive || saved?.state !== "disconnected") assert(expected.botId === bot.botId);
    return true;
  } finally { db.close(); }
}

function heldState(saved?: Saved) {
  const generation = saved?.generation ?? 0;
  const updatedAt = saved && Number.isSafeInteger(saved.updatedAt) ? saved.updatedAt : 0;
  const backups = saved?.sameBotBackupGenerations, cleanups = saved?.pendingCleanups;
  const numbers = [generation, saved?.lastAllocatedGeneration, saved?.pendingCandidate?.generation,
    saved?.pendingCleanup?.generation, ...(Array.isArray(backups) ? backups : []),
    ...(Array.isArray(cleanups) ? cleanups.map(entry => entry?.generation) : [])];
  let highest = generation;
  for (const value of numbers) if (typeof value === "number" && Number.isSafeInteger(value)) highest = Math.max(highest, value);
  // No candidates or active credentials. Return settlement leaves an already
  // disconnected state alone. Retain the unmodified source for recovery.
  return Buffer.from(JSON.stringify({ schema: "pirate.web2-telegram-setup/1", state: "disconnected",
    generation, lastAllocatedGeneration: highest, journalHold: true, updatedAt }) + "\n");
}

function crossedReceiptExpiry(db: DatabaseSync, before: number, after: number) {
  try {
    const receipt = db.prepare("SELECT 1 FROM telegram_journal WHERE key=?");
    const deliveries = db.prepare(`SELECT json_extract(value, '$.effectId') AS effect,
      json_extract(value, '$.receiptCreatedAt') AS created FROM telegram_journal
      WHERE key GLOB 'outbox:*' AND created > ? AND created <= ?`);
    for (const { effect } of deliveries.iterate(before - RECEIPT_MS, after - RECEIPT_MS)) {
      // update:community:bot:id precedes every suffix, including nested effects.
      if (typeof effect === "string" && effect.startsWith("update:") && !receipt.get(effect.split(":", 4).join(":"))) return true;
    }
    const jobs = db.prepare(`SELECT value, json_extract(value, '$.updateReceipt.createdAt') AS created
      FROM telegram_journal WHERE key GLOB 'speech-job:*' AND created > ? AND created <= ?`);
    for (const { value } of jobs.iterate(before - RECEIPT_MS, after - RECEIPT_MS)) {
      if (typeof value === "string" && !receipt.get(voiceReceipt(JSON.parse(value)).key)) return true;
    }
  } catch { /* Preserve the backup even if the journal cannot be validated. */ }
  return false;
}

function beginJournal(db: DatabaseSync) {
  const at = Date.now();
  db.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
  return at;
}

function holdJournal(db: DatabaseSync) {
  const at = beginJournal(db), after = Date.now();
  // Cleanup may have committed between the sample and first read. Retry
  // once with a fresh view. Never date the pinned view by the later clock.
  if (after <= at || !crossedReceiptExpiry(db, at, after)) return at;
  db.exec("ROLLBACK");
  return beginJournal(db);
}

export class TelegramCopy {
  readonly ordinary: Source[];
  private readonly stores: Store[];
  private readonly orphans: Source[];
  private readonly stateFile: string;
  private readonly selected: boolean;
  private before: Buffer | null | undefined;

  constructor(state: string, work: string, scanned: Source[], files: Source[], logs: Source[]) {
    this.stateFile = join(state, "wizard/telegram-bot/state.json");
    this.selected = files.some(row => row.name === TELEGRAM_STATE && row.path === this.stateFile);
    this.ordinary = [];
    this.stores = [];
    for (const row of scanned) {
      if (row.name.startsWith(ROOT + "/"))
        this.stores.push({ ...row, target: join(work, "telegram-" + this.stores.length) });
      else this.ordinary.push(row);
    }
    this.orphans = logs.filter(log => log.name.startsWith(ROOT + "/") && /\.sqlite-(wal|journal)$/.test(log.name) &&
      !this.stores.some(store => log.path === store.path + "-wal" || log.path === store.path + "-journal"));
  }

  hold() {
    this.before = readState(this.stateFile, this.selected);
    for (const store of this.stores) {
      try {
        const db = new DatabaseSync(store.path, { readOnly: true, timeout: 10_000 });
        store.db = db;
        if (db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal")
          store.heldAt = holdJournal(db);
      } catch {
        store.db?.close();
        store.db = undefined;
      }
    }
  }

  async snapshot() {
    for (const store of this.stores) {
      if (!store.db) continue;
      try {
        // Outside WAL, hold the read lock only for this store's backup.
        const at = store.heldAt ?? holdJournal(store.db);
        try { await backup(store.db, store.target, { rate: 0x7fff_ffff }); }
        finally { if (store.heldAt === undefined) store.db.exec("ROLLBACK"); }
        store.copiedAt = at;
      } catch { /* Keep readable source bytes for recovery below. */ }
    }
  }

  release() {
    for (const store of this.stores) {
      store.db?.close();
      store.db = undefined;
    }
  }

  async write(output: Output) {
    let databases = 0;
    for (const log of this.orphans) await output.file(log.name + ".recovery", log.path);
    for (const store of this.stores) {
      if (store.copiedAt !== undefined) {
        try {
          assert(databaseWhole(store.target));
          const db = new DatabaseSync(store.target);
          try { assert(db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode === "delete"); }
          finally { db.close(); }
        } catch { store.copiedAt = undefined; }
      }
      if (store.copiedAt !== undefined) {
        await output.file(store.name, store.target);
        databases++;
      } else {
        // openCopy checks every .sqlite, and placement mounts it. Raw bytes
        // belong only in returned/, never in a live database or its WAL.
        for (const suffix of ["", "-wal", "-journal"]) {
          const path = store.path + suffix;
          const info = await lstat(path).catch(error => { if (!absent(error)) throw error; return undefined; });
          if (info?.isFile()) await output.file(store.name + suffix + ".recovery", path);
        }
      }
    }

    const body = readState(this.stateFile, this.selected);
    let saved: Saved | undefined;
    let problem: { object: string; reason: string } | undefined;
    try {
      assert(body !== null);
      if (body) {
        saved = savedTelegramState(body.toString("utf8"));
        checkState(saved);
      }
    } catch {
      problem = { object: TELEGRAM_STATE, reason: "it is damaged, and a return stops with it" };
    }
    // A policy or issuer fault already has its own entry in the report.
    // Do not let an unverified policy select a fresh bot on return.
    const policyFault = !output.issuer || output.installation?.problems.some(
      row => row.object === BACKEND || row.object === ISSUER_PUBLIC);
    if (!problem && (!policyFault || this.stores.length || this.orphans.length || saved?.journalHold || saved?.disconnectedAt !== undefined ||
        saved?.state === "connected" || saved?.state === "disconnecting")) {
      try {
        assert(!policyFault);
        assert(!this.orphans.length);
        checkSnapshot(this.before, saved);
        assert(continuity(output, saved, this.stores));
      } catch {
        problem = { object: ROOT, reason: "Telegram history or delivery records could not be verified. Reconnection is on hold." };
      }
    }
    if (problem || policyFault) {
      if (body) await output.bytes(TELEGRAM_STATE + ".recovery", body);
      if (this.before && !body?.equals(this.before)) {
        await output.bytes(TELEGRAM_STATE + ".before", this.before);
        if (!saved) {
          try { saved = savedTelegramState(this.before.toString("utf8")); } catch { /* Preserve bytes only. */ }
        }
      }
      await output.bytes(TELEGRAM_STATE, heldState(saved));
    } else if (body) await output.bytes(TELEGRAM_STATE, body);
    return { databases, problem };
  }
}
