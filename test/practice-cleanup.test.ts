// What the private practice service keeps, through the site's own minute job.
//
// Ways this can fail:
// - nobody starts the clean-up on an installed site, or only after a visit;
// - words from a take that broke off stay, because it never got a history;
// - a word that was heard survives in some other record;
// - a signed score, the start or the ticket behind a drawing goes or changes;
// - something goes before thirty days are over, or an open lesson loses its
//   early recordings while it can still be finished;
// - what was already too old before the update stays, because the update's
//   indexes are missing or cover only new records;
// - one step takes everything at once and holds up whoever is singing;
// - a take that cannot be finished stops the others, or nobody hears of it;
// - the fixtures' controls answer on an installed site.
// The operator is the real installed worker in workerd on its real clock, which
// the test moves. Only the heard words are given to it instead of a provider.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { fixtureManifest, sungWords } from "../harness/karaoke-fixture.ts";
import { accounts, keys } from "../harness/runtime.ts";
import { digest, sign, type Signed, type Ticket } from "../packages/protocol/index.ts";
import { quoteIdOf, type KaraokeResultBody, type OperatorQuote } from "../packages/protocol/payments.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type { StudyLesson, StudyLessonSubmission } from "../packages/study/lesson.ts";
import { communityScheduled } from "../services/community-application.ts";
import { karaokeRoute } from "../services/karaoke.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
import type { Env } from "../services/runtime.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { telegramAuthorityStoreFixture } from "./telegram-authority-store-fixture.ts";
import { json, path, privateStudyV5Fixture, recording } from "./study-private-v5-runtime-fixture.ts";

const DAY = 86400, HEARD = "mondegreen";
const NEW_INDEXES = ["records_history_expiry", "records_unfinished_take", "records_private_study_start"];

const source = `
import runtime, { ServiceState as Installed, SpeechBudget } from "./services/karaoke-audio-runtime.ts";
export { SpeechBudget };
const real = Date.now;
let ahead = 0;
Date.now = () => real() + ahead * 1000;
export class ServiceState extends Installed {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/test/")) return super.fetch(request);
    const input = await request.json();
    if (pathname === "/test/pass") ahead += input.seconds;
    if (pathname === "/test/set") for (const [key, value] of input) this.store.set(key, value);
    if (pathname === "/test/old-version")
      for (const name of ${JSON.stringify(NEW_INDEXES)}) this.store.sql.exec("DROP INDEX IF EXISTS " + name);
    return Response.json({ now: this.store.now(), records: this.store.entries("") });
  }
}
export default runtime;`;

async function installedOperator(t: TestContext) {
  const persist = await mkdtemp(join(tmpdir(), "practice-cleanup-"));
  const script = (await build({
    stdin: { contents: source, resolveDir: process.cwd() },
    write: false, bundle: true, format: "esm", platform: "browser", target: "es2022",
    external: ["cloudflare:workers"],
  })).outputFiles[0].text;
  const now = Math.floor(Date.now() / 1000);
  const start = () => new Miniflare({
    modules: true, script, compatibilityDate: "2026-07-30", compatibilityFlags: ["nodejs_compat"],
    durableObjectsPersist: persist,
    durableObjects: {
      STATE: { className: "ServiceState", useSQLite: true },
      SPEECH_BUDGET: { className: "SpeechBudget", useSQLite: true },
    },
    // As deploy/linux/web2-private-practice-release.ts binds it.
    bindings: {
      ROLE: "operator", LOCAL_ONLY: "pirate-local-skeleton", SERVICE_MODE: "internal",
      HISTORY_RETENTION_DAYS: "30", PRIVATE_KEY: keys[2], ISSUER: accounts[1].address,
      OPERATOR_ADDRESS: accounts[2].address, COMMUNITY_ID: "fixture-community",
      COMMUNITY_DOMAIN: "community.localhost", COMMUNITY_ADDRESS: accounts[3].address,
      SIGNATURE_CHAIN_ID: "31337", PAYMENT_CHAIN_ID: "31337", CUTOFF: String(now + 900 * DAY),
      QUOTE_VALID_FROM: String(now - DAY), QUOTE_VALID_UNTIL: String(now + 900 * DAY),
    },
    outboundService: () => new Response("external_network_disabled", { status: 403 }),
  });
  let mf = start();
  t.after(async () => {
    await mf.dispose();
    await rm(persist, { recursive: true, force: true });
  });
  const post = (route: string, input: unknown = {}) =>
    mf.dispatchFetch("http://service" + route, { method: "POST", body: JSON.stringify(input) });
  const read = async <T>(route: string, input?: unknown) => {
    const response = await post(route, input);
    const text = await response.text();
    assert.equal(response.status, 200, route + " " + text);
    return JSON.parse(text) as T;
  };
  type State = { now: number; records: { key: string; value: unknown }[] };
  const manifest = fixtureManifest({ communityId: "fixture-community", audio: "", lyrics: "", title: "", artwork: "", original: true });
  let takes = 0;
  return {
    post, read,
    binding: { fetch: async (url: string, init: RequestInit) =>
      mf.dispatchFetch(url, init as Parameters<Miniflare["dispatchFetch"]>[1]) } as unknown as Fetcher,
    pass: (seconds: number) => read<State>("/test/pass", { seconds }),
    set: (records: [string, unknown][]) => read<State>("/test/set", records),
    records: async () => (await read<State>("/test/set", [])).records,
    /** The same files, as the version before this change left them. */
    async update() {
      const { now: before } = await read<State>("/test/old-version");
      await mf.dispose();
      mf = start();
      // The new process begins at the real time again.
      const { now: after } = await read<State>("/test/set", []);
      await read("/test/pass", { seconds: before - after });
    },
    /** Sings for some seconds over the real socket. It then closes. */
    async sing(seconds: number) {
      const { body: quote } = await read<Signed<OperatorQuote>>("/quote");
      const { now: issuedAt } = await read<State>("/test/set", []);
      const session = privateKeyToAccount(generatePrivateKey());
      const ticketId = digest({ take: takes++ });
      const ticket = await sign("ticket", {
        ticketId, communityId: "fixture-community", participant: accounts[5].address,
        songHash: manifest.songHash, manifestSha256: digest(manifest), sessionKey: session.address,
        operator: accounts[2].address, quoteId: quoteIdOf(quote), community: accounts[3].address,
        mode: "performance", maxPaidSegments: 4, maxDurationMs: 27000, issuedAt, expiresAt: issuedAt + 142,
      } satisfies Ticket, keys[1], 31337);
      await read("/prepare", { ticket, manifest });
      const proof = await session.signMessage({ message: "connect:" + ticketId });
      const opened = await mf.dispatchFetch(`http://service/attempt?ticketId=${ticketId}&proof=${proof}`,
        { headers: { Upgrade: "websocket" } });
      assert.equal(opened.status, 101);
      const socket = opened.webSocket!;
      socket.accept();
      await read("/test/pass", { seconds });
      const words = sungWords(manifest).filter((word) => word.endMs <= seconds * 1000);
      await read("/test/set", [["audioRelay:" + ticketId, {
        words: [...words, { ...words.at(-1)!, text: HEARD }], failedLineIds: [], forwardedWords: 0,
        forwardedFailedLineIds: [], lastSequence: 1, lastAudioEndMs: seconds * 1000,
        resolvedThroughMs: seconds * 1000, sttSequence: 1, terminal: null,
      }]]);
      socket.close(1000, "left");
      const key = "words:" + ticketId;
      for (const deadline = Date.now() + 10_000; ;) {
        const { records } = await read<State>("/test/set", []);
        if (records.some((record) => record.key === key)) break;
        assert.ok(Date.now() < deadline, "the closed socket handed no words over");
      }
      return ticketId;
    },
  };
}

test("the minute job of an installed site removes what was heard after thirty days and keeps every score", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture();
  t.after(f.close);
  const operator = await installedOperator(t);
  f.application.env.KARAOKE_OPERATOR = operator.binding;
  const minute = () => communityScheduled(f.application.env);
  const kinds = async (ticketId: string) => (await operator.records())
    .filter(({ key }) => key.endsWith(":" + ticketId)).map(({ key }) => key.split(":")[0]!).sort();
  const heard = async () => (await operator.records())
    .filter(({ value }) => JSON.stringify(value).includes(HEARD)).map(({ key }) => key);
  const kept = ["attempt", "attemptStart", "result", "ticket"];

  // One singer reads the result. The other leaves after seven seconds for good.
  const sung = await operator.sing(23);
  await operator.pass(60);
  const score = await operator.read<Signed<KaraokeResultBody>>("/result", { ticketId: sung });
  assert.equal(score.body.status, "completed");
  assert.ok(score.body.lines.some((line) => line.status === "assessed"));
  const left = await operator.sing(7);
  assert.equal((await kinds(left)).includes("history"), false);

  // Live singers are left alone.
  await minute();
  assert.equal((await kinds(left)).includes("result"), false);

  await operator.pass(2 * DAY);
  await minute();
  const broken = await operator.read<Signed<KaraokeResultBody>>("/result", { ticketId: left });
  assert.equal(broken.body.status, "abandoned");
  assert.ok(broken.body.lines.some((line) => line.status === "assessed"), "scored from the words before they go");
  await operator.pass(27 * DAY);
  await minute();
  for (const ticketId of [sung, left])
    assert.ok((await kinds(ticketId)).includes("history"), "nothing goes before thirty days");

  await operator.pass(DAY);
  await minute();
  assert.deepEqual(await heard(), []);
  // What a drawing reads again: ticket, signed start and signed result.
  for (const [ticketId, before] of [[sung, score], [left, broken]] as const) {
    assert.deepEqual(await kinds(ticketId), kept);
    assert.deepEqual(await operator.read("/result", { ticketId }), before);
    const started = await operator.read<Signed<{ ticketId: string }>>("/attempt-start", { ticketId });
    assert.equal(started.body.ticketId, ticketId);
  }
});

test("the first runs after an update clear what is already too old, a part at a time", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture();
  t.after(f.close);
  const operator = await installedOperator(t);
  f.application.env.KARAOKE_OPERATOR = operator.binding;
  const left = await operator.sing(7);
  const { now } = await operator.pass(0);
  // Finished takes that nobody downloaded, and one that has lost its ticket.
  const many = Array.from({ length: 45 }, (_, n) => digest({ old: n }));
  await operator.set(many.flatMap((id): [string, unknown][] => [
    ["history:" + id, { expiresAt: now + 30 * DAY, observations: [HEARD] }],
    ["words:" + id, [HEARD]], ["result:" + id, { score: id }],
  ]));
  const torn = "0x" + "0".repeat(64);
  await operator.set([["attempt:" + torn, { ticketId: torn, startedAt: now, finalized: false }], ["words:" + torn, [HEARD]]]);
  await operator.pass(70 * DAY);
  await operator.update();

  const histories = async () => (await operator.records()).filter(({ key }) => key.startsWith("history:")).length;
  // The installed site keeps a clock for each job, and tells the operator from it.
  let clock = 0;
  const log: string[] = [], jobs = new ScheduledJobs(() => clock, (line) => log.push(line));
  const minute = async () => {
    await communityScheduled(f.application.env, undefined, jobs);
    clock += 60_000;
  };
  await minute();
  const rest = await histories();
  assert.ok(rest > 0 && rest < 45, "one step takes a part: " + rest);
  await minute();
  await minute();
  assert.equal(await histories(), 0);
  assert.ok(log.some((line) => line.includes("practice_cleanup_unfinished")));
  assert.ok(jobs.failing().some(({ job }) => job === "practice_cleanup"),
    "the operator hears of the take that cannot be finished");
  const records = await operator.records();
  assert.deepEqual(records.filter(({ value }) => JSON.stringify(value).includes(HEARD)).map(({ key }) => key), ["words:" + torn]);
  assert.equal(records.filter(({ key }) => key.startsWith("result:")).length, 46);
  assert.ok(records.some(({ key }) => key === "result:" + left));
});

test("an installed practice service has no fixture controls", { timeout: 120_000 }, async (t) => {
  const operator = await installedOperator(t);
  await operator.set([["words:private", [HEARD]]]);
  for (const [route, input] of [
    ["/__clock", { now: 4_000_000_000 }], ["/__fault", { key: "fault:x", value: 1 }],
    ["/__state", {}], ["/__correct", { ticketId: "0x" }],
  ] as const) {
    const response = await operator.post(route, input);
    assert.deepEqual([response.status, await response.text()], [404, "not_found"], route);
  }
  assert.deepEqual((await operator.records()).map(({ key }) => key), ["words:private"]);
});

test("a Study lesson goes as a whole after its last recording, and its prize entry stays", { timeout: 240_000 }, async () => {
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
  // The operator's real store on real SQLite, on the fixture's clock.
  const { store, database } = telegramAuthorityStoreFixture({ now: () => 0, sources: [], rpcUrl: "" });
  const f = await privateStudyV5Fixture(port, { dailyUnits: 100, operatorStore: store });
  try {
    store.now = () => Math.floor(f.clock() / 1000);
    const cleanUp = async () => {
      const response = await karaokeRoute(new Request("http://service/practice-cleanup", { method: "POST" }),
        { ...f.operatorEnv, SERVICE_MODE: "internal" } as unknown as Env, store, {} as DurableObjectState);
      assert.equal(response?.status, 200);
    };
    const about = (id: string) => store.entries("").filter(({ key, value }) =>
      (key + JSON.stringify(value)).includes(id)).map(({ key }) => key.split(":")[0]!);
    const entries = async () => (await f.db.prepare(
      "SELECT key,value FROM karaoke_state WHERE key>='studyV5RewardResult:' AND key<'studyV5RewardResult;'").all()).results;
    const say = async (lesson: StudyLesson, auth: Record<string, string>) => {
      f.advance(7000);
      const { attempt } = await json<{ attempt: StudyAttempt }>(await f.post(path(lesson.lessonId) + "/attempts", {
        presentationNumber: lesson.current!.presentationNumber, takeNumber: lesson.current!.takeNumber }, auth));
      f.heard(attempt.line.text);
      return (await json<StudyLessonSubmission>(await f.call(
        `${path(lesson.lessonId)}/attempts/${attempt.attemptId}/audio`, recording(auth)))).lesson;
    };
    const first = await f.login(), second = await f.login(6);
    let done = (await f.start(first)).lesson, open = (await f.start(second)).lesson;
    while (done.current) done = await say(done, first);
    assert.equal(done.status, "completed");
    const prize = await entries();
    assert.equal(prize.length, 1);
    open = await say(open, second);

    for (let day = 0; day < 29; day++) f.advanceDay();
    open = await say(open, await f.login(6));
    const whole = about(open.lessonId).length;
    await cleanUp();
    assert.ok(about(done.lessonId).includes("studyV5PrivateResult"));

    for (let day = 0; day < 3; day++) f.advanceDay();
    await cleanUp();
    assert.deepEqual(about(done.lessonId), []);
    assert.deepEqual(await entries(), prize);
    assert.equal(about(open.lessonId).length, whole, "a lesson that ended later is still whole");

    for (let day = 0; day < 29; day++) f.advanceDay();
    await cleanUp();
    assert.deepEqual(about(open.lessonId), []);
  } finally {
    await f.dispose();
    database.close();
  }
});
