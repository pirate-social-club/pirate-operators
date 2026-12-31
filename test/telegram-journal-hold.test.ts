import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createWeb2TelegramSetup } from "../apps/community-wizard/server/web2-telegram-setup.ts";
import { BACKEND, ISSUER_PUBLIC } from "../deploy/linux/community-copy-checks.ts";
import { TelegramCopy, TELEGRAM_STATE } from "../deploy/linux/community-copy-telegram.ts";
import { finishCommunityReturn } from "../deploy/linux/community-return-finish.ts";
import { settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { permitHostReturn } from "../deploy/linux/web2-host-return.ts";
import { web2HostIssuerPublic } from "../deploy/linux/web2-host-issuer.ts";
import { actorKey, TELEGRAM_HISTORY_MS, TELEGRAM_OPEN_MS } from "../packages/telegram/contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import { CURRENT_RETURN, permitDigest } from "../services/return-marker.ts";
import type { TelegramAlarmStorage } from "../services/telegram-alarm.ts";
import { TelegramBot } from "../services/telegram-bot.ts";
import { telegramCleanup } from "../services/telegram-cleanup.ts";
import type { TelegramOutbound } from "../services/telegram-outbox.ts";
import { telegramTrialRetention } from "../services/telegram-retention.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { copyRelease } from "./fixtures/community-copy-plan.ts";
import { journalSite } from "./fixtures/telegram-journal-return.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor, journalFixture } from "./telegram-fixture.ts";

// An empty replacement, a foreign registration or valid JSON without a
// receipt could all look like a healthy SQLite backup. None permits a retry.
async function connected(t: TestContext) {
  const site = await journalSite(t);
  assert.equal((await site.connect(site.state, 0)).state, "connected");
  await mkdir(dirname(site.file), { recursive: true, mode: 0o700 });
  return site;
}

async function held(site: Awaited<ReturnType<typeof connected>>, generation = actor.generation) {
  const copy = await site.copyAndPlace();
  assert(copy.problems.some(row => /telegram/i.test(row.object)));
  assert.equal(copy.receipt, undefined);
  assert.equal(copy.advanced, false);
  const directory = join(copy.placed, "wizard/telegram-bot");
  let requests = 0;
  const reopen = () => createWeb2TelegramSetup({ directory, apiOrigin: "https://bot.invalid",
    async transport() { requests++; throw Error("unexpected_bot_request"); } });
  const wizard = await reopen();
  assert.equal((await wizard.read()).state, "disconnected");
  assert.equal((await wizard.read()).generation, generation);
  await wizard.act("telegram-skip", {}, {});
  const next = await reopen();
  const input = { baseGeneration: generation, botToken: actor.botId + ":" + randomBytes(24).toString("base64url"),
    requestId: randomBytes(16).toString("hex") };
  assert.equal((await next.act("telegram-connect", input, { origin: site.origin })).state, "unavailable");
  assert.equal((await next.act("telegram-check", {}, { origin: site.origin })).state, "unavailable");
  assert.equal(requests, 0);
  return copy;
}

test("a cleanup wake after journal loss cannot make disconnected history whole", async t => {
  const site = await connected(t);
  const bot = await botFixture({ path: site.file, communityId: site.communityId, guestsOnly: true });
  try { await bot.command("/help"); } finally { bot.dispose(); }
  await (await site.setup(site.state)).act("telegram-disconnect", { baseGeneration: actor.generation }, { origin: site.origin });
  await rm(site.file);
  journalFixture(site.file).close();
  await held(site);
});

test("an intact store from another community cannot stand in for a missing journal", async t => {
  const site = await connected(t);
  assert.notEqual(actor.communityId, site.communityId);
  const bot = await botFixture({ path: site.file, guestsOnly: true });
  bot.dispose();
  await held(site);
});

test("a null receipt cannot reopen delivery even when SQLite and JSON both read", async t => {
  const site = await connected(t);
  const bot = await botFixture({ path: site.file, communityId: site.communityId, guestsOnly: true });
  try { await bot.command("/help"); } finally { bot.dispose(); }
  const db = new DatabaseSync(site.file);
  try { assert.equal(db.prepare("UPDATE telegram_journal SET value='null' WHERE key GLOB 'update:*'").run().changes, 1); }
  finally { db.close(); }
  await held(site);
});

test("an unreadable store stays available as recovery bytes outside the mounted databases", async t => {
  const site = await connected(t);
  const damaged = Buffer.from("unreadable journal");
  await writeFile(site.file, damaged);
  const copy = await held(site);
  await assert.rejects(readFile(copy.path), { code: "ENOENT" });
  const recovery = join(copy.placed, "returned/state", relative(site.state, site.file) + ".recovery");
  assert.deepEqual(await readFile(recovery), damaged);
  assert.deepEqual(await readFile(join(copy.placed, "returned/state/wizard/telegram-bot/state.json.recovery")),
    await readFile(join(site.state, "wizard/telegram-bot/state.json")));
});

test("a damaged alarm index beside an intact journal is kept for recovery and holds reconnect", async t => {
  const site = await connected(t);
  await journal(site, async bot => { await bot.command("/help"); });
  const index = join(dirname(site.file), "metadata.sqlite"), damaged = Buffer.from("unreadable index");
  await writeFile(index, damaged);
  const copy = await held(site);
  assert.deepEqual(await readFile(join(copy.placed, "returned/state", relative(site.state, index) + ".recovery")), damaged);
});

test("loss of both Wizard state and journal cannot turn a configured site into a skipped one", async t => {
  const site = await connected(t);
  await rm(join(site.state, "wizard/telegram-bot/state.json"));
  await held(site, 0);
});

test("an unanswered delivery cannot stand in for its missing replay receipt", async t => {
  const site = await connected(t);
  const bot = await botFixture({ path: site.file, communityId: site.communityId, guestsOnly: true });
  try {
    bot.advance(Date.now() - bot.now());
    bot.deliveryMode("unknown");
    const { update } = await bot.command("/help");
    const key = `update:${site.communityId}:${actor.botId}:${update.update_id}`;
    assert(bot.store.get(key));
    bot.store.delete(key);
  } finally { bot.dispose(); }
  await held(site);
});

type Site = Awaited<ReturnType<typeof connected>>;
type Bot = Awaited<ReturnType<typeof botFixture>>;
async function journal<T>(site: Pick<Site, "file" | "communityId">, change: (bot: Bot) => Promise<T>) {
  const bot = await botFixture({ path: site.file, communityId: site.communityId, guestsOnly: true });
  try {
    bot.advance(Date.now() - bot.now());
    return await change(bot);
  } finally { bot.dispose(); }
}

// A valid prompt and debit can still leave an answer that resume cannot apply.
// Compare the private rows without printing them or opening a writable journal.
function journalRows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return JSON.stringify(db.prepare("SELECT key,value FROM telegram_journal ORDER BY key").all()); }
  finally { db.close(); }
}

async function pendingAnswer(bot: Bot, settling: boolean) {
  const lesson = await bot.study.start(bot.botOptions.scope, "song-one", "first");
  await bot.command("/resume");
  if (settling) bot.speech.admission.resolve = async () => { throw Error("receipt_pending"); };
  assert.equal((await bot.webhook(bot.voiceUpdate())).status, 200);
  for (const row of bot.store.entries<string>("update-ready:")) await bot.bot.processUpdate(row.value);
  const [ready] = bot.store.entries<string>("job-ready:");
  const job = await bot.speech.work(ready.value);
  assert.equal(job.state, settling ? "settling" : "assessed");
  assert(job.grade && job.resolution?.state === "succeeded");
  assert.equal(bot.trial.record(job.actor, lesson.id).state.currentAttemptId, job.id);
  assert(job.reservation?.started && job.reservation.keyGeneration && job.audioDigest && job.retry === 0);
  return { lesson, job };
}

async function checkCopy(site: Site, complete: boolean, generation = actor.generation) {
  const before = journalRows(site.file);
  const copy = complete ? await site.copyAndPlace() : await held(site, generation);
  assert(journalRows(site.file) === before && journalRows(copy.path) === before);
  assert.doesNotMatch(JSON.stringify(copy.problems), /private fixture|heardTranscript/);
  if (complete) {
    assert.deepEqual(copy.problems, []);
    assert.equal(copy.receipt, "sha256");
    assert.equal(copy.advanced, true);
  } else {
    assert(copy.problems.some(row => row.object === "state/data/telegram"));
    assert.deepEqual(await readFile(join(copy.placed, "returned", TELEGRAM_STATE + ".recovery")),
      await readFile(join(dirname(site.state), TELEGRAM_STATE)));
  }
  return copy;
}

async function recopySite(t: TestContext, copy: Awaited<ReturnType<Site["copyAndPlace"]>>) {
  const repeat = await journalSite(t);
  await mkdir(dirname(repeat.file), { recursive: true, mode: 0o700 });
  await mkdir(join(repeat.state, "wizard/telegram-bot"), { mode: 0o700 });
  await copyFile(copy.path, repeat.file);
  await copyFile(join(dirname(copy.placed), TELEGRAM_STATE), join(dirname(repeat.state), TELEGRAM_STATE));
  return repeat;
}

const settlingCases = ["contradictory verdict", "exact expiry", "legacy grade", "missing generation", "invalid generation",
  "missing audio digest", "malformed audio digest", "missing retry", "negative retry", "fractional retry", "unsafe retry",
  "older reservation", "conflicting marker", "damaged returned receipt", "returned receipt", "ordinary stop"];
for (const scenario of ["malformed grade", "unknown resolution", "invalid digest", "legacy assessment", ...settlingCases]) {
  test(`copy checks a pending guest assessment with ${scenario}`, async t => {
    const site = await connected(t);
    const legacy = scenario === "legacy grade", boundary = legacy || scenario === "exact expiry";
    const complete = legacy || scenario === "legacy assessment" ||
      ["older reservation", "returned receipt", "ordinary stop"].includes(scenario);
    await journal(site, async bot => {
      const settling = settlingCases.includes(scenario);
      if (boundary) bot.advance(-TELEGRAM_OPEN_MS);
      const { lesson, job } = await pendingAnswer(bot, settling), key = "speech-job:" + job.id;
      assert(job.grade && job.resolution && job.reservation);
      if (scenario === "conflicting marker") bot.store.set("return-assessed:" + job.id, "trial:other");
      if (scenario === "damaged returned receipt") {
        bot.store.set("return-assessed:" + job.id, `trial:${actorKey(job.actor)}:${lesson.id}`);
        bot.store.delete("job-ready:" + job.id);
        bot.store.set(key, { ...job, resolution: undefined });
      }
      if (scenario === "ordinary stop") {
        assert(bot.study.stop(job.actor, 21, bot.now()));
        const closed = bot.trial.record(job.actor, lesson.id);
        assert.equal(closed.state.status, "abandoned");
        assert.equal(closed.closedReceiptAttemptId, undefined);
      }
      if (scenario === "missing generation") bot.store.set(key, { ...job, reservation: { ...job.reservation, keyGeneration: undefined } });
      if (scenario === "invalid generation") bot.store.set(key, { ...job, reservation: { ...job.reservation, keyGeneration: 1 } });
      if (scenario === "missing audio digest") bot.store.set(key, { ...job, audioDigest: undefined });
      if (scenario === "malformed audio digest") bot.store.set(key, { ...job, audioDigest: "0x01" });
      if (scenario === "missing retry") bot.store.set(key, { ...job, retry: undefined });
      if (scenario === "negative retry") bot.store.set(key, { ...job, retry: -1 });
      if (scenario === "fractional retry") bot.store.set(key, { ...job, retry: 0.5 });
      if (scenario === "unsafe retry") bot.store.set(key, { ...job, retry: Number.MAX_SAFE_INTEGER + 1 });
      if (scenario === "older reservation") bot.store.set(key, {
        ...job, reservation: { ...job.reservation, keyGeneration: "previous-key" }, retry: 1,
      });
      if (scenario === "legacy assessment") bot.store.set(key, {
        ...job, reservation: { started: true }, audioDigest: undefined, retry: undefined,
      });
      if (scenario === "malformed grade") bot.store.set(key, { ...job, grade: { correct: true } });
      if (scenario === "unknown resolution") bot.store.set(key, { ...job, resolution: { ...job.resolution, state: "unknown" } });
      if (scenario === "invalid digest") bot.store.set(key, { ...job, resolution: { ...job.resolution, evidenceDigest: "" } });
      if (scenario === "contradictory verdict") bot.store.set(key, { ...job, grade: { ...job.grade, correct: !job.grade.correct } });
      if (boundary) bot.store.set(key, {
        ...job, finishedAt: lesson.startedAt + TELEGRAM_OPEN_MS - (legacy ? 1 : 0),
        grade: { ...job.grade, heardTranscript: "private fixture" },
      });
    });
    if (scenario === "returned receipt") settleTelegram(site.file);
    await checkCopy(site, complete);
  });
}

// Return clears ready work. Closure drops the prompt, but expiry still needs
// the exact reservation, debit and return marker on the next copy.
for (const end of ["/stop", "timeout"]) {
  test(`a second copy preserves the outstanding receipt after ${end}`, async t => {
    const site = await connected(t), { communityId } = site;
    const { lesson, job } = await journal(site, bot => pendingAnswer(bot, true));
    assert("voiceFingerprint" in job && typeof job.voiceFingerprint === "string" && job.voiceFingerprint.length > 0);
    const copy = await checkCopy(site, true);
    settleTelegram(copy.path);
    const next = await site.connect(copy.placed, actor.generation);
    assert(next.state === "connected" && next.generation === 2);
    const who = { ...job.actor, generation: next.generation }, owner = actorKey(who);
    const trial = `trial:${owner}:${lesson.id}`, key = "speech-job:" + job.id;
    const marker = "return-assessed:" + job.id, debit = "trial-quota-debit:" + job.id;
    const closed = await journal({ file: copy.path, communityId }, async bot => {
      bot.grants.configure({ ...who, enabled: true });
      keepTelegramChats(bot.store, who, bot.now());
      if (end === "/stop") {
        const current = new TelegramBot({ ...bot.botOptions, scope: who });
        const response = await current.webhook(new Request(site.origin + "/api/telegram/webhook", {
          method: "POST", body: JSON.stringify(bot.message("/stop", 21)),
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": current.webhookSecret },
        }));
        assert.equal(response.status, 200);
        await current.tick();
      } else {
        bot.advance(lesson.startedAt + TELEGRAM_OPEN_MS - bot.now());
        telegramTrialRetention(bot.trial, communityId);
      }
      const record = bot.trial.record(who, lesson.id);
      assert.equal(record.state.status, "abandoned");
      assert.equal(record.closedReceiptAttemptId, job.id);
      assert.equal(bot.store.get(marker), trial);
      assert.equal(bot.store.get("job-ready:" + job.id), undefined);
      assert.equal(bot.store.get<TelegramStudyWork>(key)?.state, "settling");
      return record;
    });

    const cases = end === "/stop"
      ? ["retry", "generation", "started", "debit", "marker", "ready", "closed id", "cancelled"]
      : ["retry", "audio digest", "grade", "resolution", "pending", "wrong day", "old debit"];
    for (const damage of [...cases, "intact"]) await t.test(damage, async sub => {
      const repeat = await recopySite(sub, copy);
      const { store, close } = journalFixture(repeat.file);
      try {
        const saved = store.get<TelegramStudyWork>(key)!;
        assert(saved.reservation && saved.resolution);
        if (damage === "retry") store.set(key, { ...saved, retry: undefined });
        if (damage === "generation") store.set(key, { ...saved, reservation: { started: true } });
        if (damage === "started") store.set(key, { ...saved, reservation: { ...saved.reservation, started: false } });
        if (damage === "audio digest") store.set(key, { ...saved, audioDigest: null });
        if (damage === "grade") store.set(key, { ...saved, grade: { correct: true } });
        if (damage === "resolution") store.set(key, { ...saved, resolution: { ...saved.resolution, state: "unknown" } });
        if (damage === "debit") store.delete(debit);
        if (damage === "wrong day") store.set(debit, { actor: who, lessonId: lesson.id, day: job.reservedDay + 1 });
        if (damage === "old debit") store.set(debit, { actor: job.actor, lessonId: lesson.id, day: job.reservedDay });
        if (damage === "marker") store.delete(marker);
        if (damage === "ready") store.set("job-ready:" + job.id, job.id);
        if (damage === "pending") store.delete(`lesson-pending:${owner}:${lesson.id}`);
        if (damage === "closed id") store.set(trial, { ...closed, closedReceiptAttemptId: undefined });
        // The receipt can finish while /stop closes the lesson.
        if (damage === "cancelled") {
          store.set(key, { ...saved, state: "cancelled", grade: null, voice: null, failure: "telegram_authority_changed" });
          store.delete(marker);
        }
      } finally { close(); }
      const again = await checkCopy(repeat, damage === "intact" || damage === "cancelled", who.generation);
      if (damage !== "intact") return;
      settleTelegram(again.path);
      // Bootstrap before loading generation two, as in telegram-community-return.
      const restored = await botFixture({ communityId, guestsOnly: true });
      try {
        restored.database.prepare("ATTACH DATABASE ? AS restored").run(again.path);
        restored.database.exec("INSERT OR REPLACE INTO telegram_journal SELECT * FROM restored.telegram_journal; DETACH DATABASE restored");
        restored.advance(closed.state.completedAt! + TELEGRAM_HISTORY_MS - restored.now());
        assert.equal(telegramTrialRetention(restored.trial, communityId).erased, 0);
        assert.deepEqual(restored.store.get<TelegramStudyWork>(key)?.grade, job.grade);
        restored.advance(1);
        const result = telegramTrialRetention(restored.trial, communityId);
        assert.equal(result.recoveryHeld, 0);
        assert.equal(result.erased, 1);
        for (const removed of [key, marker, `session:${owner}:${lesson.id}`]) assert.equal(restored.store.get(removed), undefined);
        assert.deepEqual(restored.store.get(debit), { actor: who, lessonId: lesson.id, day: job.reservedDay });
        assert.deepEqual(restored.store.get("job-tombstone:" + job.id), {
          id: job.id, lessonId: lesson.id, voiceFingerprint: job.voiceFingerprint, state: "settling",
          audioDigest: job.audioDigest, retry: job.retry, finishedAt: job.finishedAt,
          reservation: job.reservation, resolution: job.resolution,
        });
      } finally { restored.dispose(); }
    });
  });
}

for (const damage of ["numeric flag", "missing receipt", "both guards gone", "wrong effect target", "missing effect index"]) {
  test(`a reply with ${damage} blocks reconnect before transport`, async t => {
    const site = await connected(t);
    await journal(site, async bot => {
      const uncertain = damage === "numeric flag";
      if (uncertain) bot.deliveryMode("unknown");
      const { update } = await bot.command("/help");
      const [row] = bot.store.entries<TelegramOutbound>("outbox:");
      assert.equal(row.value.state, uncertain ? "unknown" : "sent");
      const effect = bot.store.entries<string>("outbox-effect:").find(entry => entry.value === row.key);
      assert(effect);
      if (uncertain) bot.store.set(row.key, { ...row.value, unrecoverable: 1 });
      if (damage === "missing receipt" || damage === "both guards gone")
        bot.store.delete(`update:${site.communityId}:${actor.botId}:${update.update_id}`);
      if (damage === "both guards gone" || damage === "missing effect index") bot.store.delete(effect.key);
      if (damage === "wrong effect target") bot.store.set(effect.key, row.key + "0");
    });
    await held(site);
  });
}

test("a queued update cannot lose its replay index", async t => {
  const site = await connected(t);
  await journal(site, async bot => {
    assert.equal((await bot.webhook(bot.message("/help"))).status, 200);
    const [ready] = bot.store.entries("update-ready:");
    bot.store.delete(ready.key);
  });
  await held(site);
});

test("waiting follow-ups share the original update receipt", async t => {
  const site = await connected(t);
  await journal(site, async bot => {
    await bot.command("/help");
    const [{ value }] = bot.store.entries<TelegramOutbound>("outbox:");
    for (const suffix of ["unsent", "pin", "unpin"])
      bot.outbox.enqueue(value.actor, value.effectId + ":" + suffix, { kind: "text", text: "Follow-up" });
  });
  assert.deepEqual((await site.copyAndPlace()).problems, []);
});

test("daily cleanup may retire a receipt while the disconnected delivery waits", async t => {
  const site = await connected(t);
  await journal(site, async bot => {
    bot.advance(-8 * 86_400_000);
    bot.deliveryMode("unknown");
    await bot.command("/help");
    bot.grants.configure({ ...actor, communityId: site.communityId, enabled: false });
    const alarms = {
      getAlarm: async () => null, setAlarm: async () => {},
      transaction: async (operation: (own: unknown) => Promise<unknown>) => operation(alarms),
    } as unknown as TelegramAlarmStorage;
    await telegramCleanup(Object.assign(alarms, bot.storage), async () => {});
    assert.equal(bot.store.entries("update:").length, 0);
    assert.equal(bot.store.entries<TelegramOutbound>("outbox:")[0].value.state, "unknown");
  });
  await (await site.setup(site.state)).act("telegram-disconnect", { baseGeneration: 1 }, { origin: site.origin });
  const copy = await site.copyAndPlace();
  assert.deepEqual(copy.problems, []);
  assert.equal(copy.receipt, "sha256");
});

// Finish can discard the registration along with the candidate, or reuse its allocation.
async function finishReturn(state: string) {
  const database = join(state, "data/db"), plans = join(state, "plans");
  const db = new DatabaseSync(join(database, "community.sqlite"), { readOnly: true });
  let plan: string;
  try { plan = String(db.prepare("SELECT original_json FROM native_application_original WHERE singleton=1").get()!.original_json); }
  finally { db.close(); }
  // Use the already committed fixture plan. The old and new addresses coincide, so no socket opens.
  const { installationId, durableScope, hostFingerprint, draft } = JSON.parse(plan).record.body;
  const provision = join(state, "provision.json");
  await writeFile(provision, JSON.stringify({ bindingPolicyBody: { installationId, graph: { durableScope }, hostFingerprint } }), { mode: 0o600 });
  await permitHostReturn({ state, plans, provision, issuerDir: join(dirname(state), "keys/issuer") });
  // The earlier run that committed this plan left its hold and its marker.
  const permit = JSON.parse(await readFile(join(plans, "web2-return.json"), "utf8"));
  const { copySha256 } = permit.body, returnId = "b".repeat(64);
  await writeFile(join(plans, RETURN_HOLD), JSON.stringify({ schema: "pirate.community-return-hold/1", copySha256, returnId }), { mode: 0o600 });
  const committed = new DatabaseSync(join(database, "community.sqlite"));
  try {
    committed.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .run(CURRENT_RETURN, JSON.stringify({ returnId, copySha256, permitSha256: permitDigest(permit) }));
  } finally { committed.close(); }
  await writeFile(join(state, "returned/site.json"), JSON.stringify({
    schema: "pirate.community-return-site/1", hostname: new URL(draft.origin).hostname, own: ["::1"], old: ["::1"],
    accounts: { operator: { address: "operator", transactions: 0 } }, readAt: Date.now() - 600_000,
  }), { mode: 0o600 });
  const result = await finishCommunityReturn({
    maintenance: join(state, "maintenance"), plans, plan, hostFingerprint, ...copyRelease,
    stores: { database, telegram: join(state, "data/telegram") }, look: { addresses: async () => [] },
    transactions: async () => 0, assertApproved: async () => {}, assertStopped: async () => {},
  });
  assert.equal(result?.botDisconnected, true);
  assert.equal(result?.telegram.length, 2); // The journal and the alarm index.
}

for (const scenario of ["intact", "stale", "pending"]) {
  const stale = scenario === "stale", pending = scenario === "pending";
  test(pending ? "return clears an unconfirmed reconnect and the journal copies again before generation four" :
    `a declined rotation preserves the last active registration and ${stale ? "rejects a stale" : "accepts its"} journal`, async t => {
    const site = await connected(t);
    await journal(site, async bot => { await bot.command("/help"); });
    if (stale) assert.equal((await site.connect(site.state, 1)).state, "connected");
    const baseGeneration = stale ? 2 : 1;
    let status = 401;
    const wizard = await createWeb2TelegramSetup({
      directory: join(site.state, "wizard/telegram-bot"), apiOrigin: "https://bot.invalid",
      async transport(input) {
        if (String(input).endsWith("/getMe"))
          return Response.json({ ok: true, result: { id: actor.botId, is_bot: true, username: "lessons_bot" } });
        if (String(input).endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: { url: "" } });
        return Response.json({ ok: false, error_code: status }, { status });
      },
    });
    const attempt = (baseGeneration: number) => wizard.act("telegram-connect", { baseGeneration,
      botToken: actor.botId + ":" + randomBytes(24).toString("base64url"), requestId: randomBytes(16).toString("hex"),
    }, { origin: site.origin });
    assert.equal((await attempt(baseGeneration)).state, "declined");
    const disconnected = await (await site.setup(site.state)).act("telegram-disconnect", { baseGeneration }, { origin: site.origin });
    assert(disconnected.state === "disconnected" && disconnected.generation === baseGeneration + 1);
    if (stale) return void await held(site, disconnected.generation);
    if (pending) {
      status = 503;
      const staged = await attempt(disconnected.generation);
      assert(staged.state === "unconfirmed" && staged.generation === 3);
    }
    const copy = await site.copyAndPlace();
    assert.deepEqual(copy.problems, []);
    if (pending) {
      assert.equal(copy.receipt, "sha256");
      await finishReturn(copy.placed);
      const path = join(dirname(copy.placed), TELEGRAM_STATE);
      const saved = JSON.parse(await readFile(path, "utf8"));
      assert.equal(saved.state, "disconnected");
      assert.equal(saved.botId, undefined);
      assert.equal(saved.pendingCandidate, undefined);
      assert.equal(saved.generation, 2);
      assert.equal(saved.lastAllocatedGeneration, 3);
      assert.deepEqual(saved.lastActive, { generation: 1, botId: actor.botId });

      // Give a fresh copy fixture exactly the two returned Telegram files.
      const repeat = await recopySite(t, copy);
      const again = await repeat.copyAndPlace();
      assert.deepEqual(again.problems, []);
      assert.equal(again.receipt, "sha256");
      const next = await repeat.connect(again.placed, 2);
      assert(next.state === "connected" && next.generation === 4);
      return;
    }
    const next = await site.connect(copy.placed, disconnected.generation);
    assert(next.state === "connected" && next.generation === disconnected.generation + 1);
  });
}

test("damaged cleanup entries stay in recovery without breaking Wizard startup", async t => {
  const site = await connected(t);
  await journal(site, async bot => { await bot.command("/help"); });
  const path = join(dirname(site.state), TELEGRAM_STATE);
  const damaged = JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), pendingCleanups: [null] });
  await writeFile(path, damaged);
  const copy = await held(site);
  assert.equal(await readFile(join(copy.placed, "returned", TELEGRAM_STATE + ".recovery"), "utf8"), damaged);
});

test("orphan SQLite logs survive only as recovery data", async t => {
  const site = await connected(t);
  const logs = ["-wal", "-journal"];
  for (const suffix of logs) await writeFile(site.file + suffix, "surviving" + suffix);
  const copy = await held(site);
  for (const suffix of logs) {
    await assert.rejects(readFile(copy.path + suffix), { code: "ENOENT" });
    const path = join(copy.placed, "returned/state", relative(site.state, site.file) + suffix + ".recovery");
    assert.equal(await readFile(path, "utf8"), "surviving" + suffix);
  }
});

// Change the Wizard between the actual read transaction and archive write.
for (const moved of [false, true]) {
  test(`polling status can change during copy${moved ? " but advancing the offset holds replay" : ""}`, async t => {
    const site = await connected(t), root = dirname(site.state);
    await journal(site, async bot => { await bot.command("/help"); });
    const path = join(root, TELEGRAM_STATE);
    const saved = { ...JSON.parse(await readFile(path, "utf8")), polling: "connected" };
    await writeFile(path, JSON.stringify(saved));
    const copy = new TelegramCopy(site.state, root, [{ name: relative(root, site.file), path: site.file }],
      [{ name: TELEGRAM_STATE, path }], []);
    try {
      copy.hold();
      await copy.snapshot();
    } finally { copy.release(); }
    await writeFile(path, JSON.stringify({ ...saved, polling: "conflict", ...(moved && { nextUpdate: { offset: 2, at: 1 } }) }));
    const archived = new Map<string, Buffer>();
    const result = await copy.write({
      backend: await readFile(join(root, BACKEND)),
      issuer: web2HostIssuerPublic(JSON.parse(await readFile(join(root, ISSUER_PUBLIC), "utf8"))),
      installation: { installationId: "community-example", durableScope: "a".repeat(64),
        config: { communityId: site.communityId }, problems: [] },
      async file(name, source) { archived.set(name, await readFile(source)); },
      async bytes(name, body) { archived.set(name, body); },
    });
    assert.equal(!!result.problem, moved);
    const state = JSON.parse(archived.get(TELEGRAM_STATE)!.toString());
    if (moved) assert.equal(state.journalHold, true);
    else assert.equal(state.polling, "conflict");
  });
}
