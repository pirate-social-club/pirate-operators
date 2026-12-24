// The end and the renewal of the owner's permission, with the parts a real
// server uses: firstSongRuntime, the live Directory, the community's own pin
// service and the database's own clock. Short windows really run out here. Only
// the last two tests hold this process's clock back.
//
// Ways this can fail:
// - a song waits for ever without a word, or is refused for good, because the
//   end fell between two checks;
// - something is uploaded, posted or asked for after the end;
// - a song is ended by a renewal nobody could prove, or its author cannot post
//   the same recording again;
// - a post signed in time loses its own outcome.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MEDIA_ROOM_PATH } from "../packages/community-media/room.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { loadJob, type ExternalOperation, type PublicationJob } from "../packages/community/publication-store.ts";
import { ownerBudgetKey } from "../packages/release/owner-grant.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
type Owner = Awaited<ReturnType<Fixture["login"]>>;
type Job = PublicationJob & { error_code: string | null; due_at: number };
/** Long enough to bring a song to its step on one slow processor. */
const WINDOW_SECONDS = 60;
const FIFTEEN_MINUTES = 15 * 60_000;
const realNow = Date.now.bind(Date);
const until = (at: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, at - realNow())));

async function setUp(t: TestContext) {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), seconds = Math.floor(realNow() / 1000);
  const window = { validFrom: seconds - 900, expiresAt: seconds + WINDOW_SECONDS };
  const grant = await f.installOwnerWindow(window), end = window.expiresAt * 1000;
  /** A slow machine is no fault of the product, and must not look like one. */
  const reached = (step: string, spare = 0) => {
    const left = end - realNow();
    t.diagnostic(`${step} reached ${Math.round(WINDOW_SECONDS - left / 1000)} s into a window of ${WINDOW_SECONDS} s`);
    assert.ok(left > spare, `SETUP TOO SLOW: ${step} came ${Math.round(left / 1000)} s before the end, ${spare / 1000} s are needed. Nothing was tested.`);
  };
  return { f, owner, end, grant, reached };
}
type Reach = Awaited<ReturnType<typeof setUp>>["reached"];
const read = async (f: Fixture, jobId: string) => await loadJob(f.application.db, jobId) as Job;
const state = async (f: Fixture, jobId: string) => {
  const { phase, error_code } = await read(f, jobId);
  return [phase, error_code];
};
async function deliver(f: Fixture, jobId: string) {
  await communityQueue({ messages: [{ body: { jobId }, ack() {}, retry() {} } as Message<{ jobId: string }>] }, f.application.env);
  return read(f, jobId);
}
class Reached extends Error {
  readonly jobId: string;
  constructor(jobId: string) {
    super("reached");
    this.jobId = jobId;
  }
}
/** Publishes until the song is about to be delivered in the wanted state. */
async function songUntil(f: Fixture, owner: Owner, reached: Reach, wanted: (job: Job) => boolean) {
  let phase = "";
  try {
    await f.publish(owner, {
      deliver: async (jobId, run) => {
        const job = await read(f, jobId), stop = wanted(job);
        if (stop || job.phase !== phase) reached(phase = job.phase, 12_000);
        if (stop) throw new Reached(jobId);
        await run();
      },
    });
  } catch (error) {
    if (!(error instanceof Reached)) throw error;
    return error.jobId;
  }
  return assert.fail("the song never came to that step");
}
async function assertWaits(f: Fixture, jobId: string, phase: string) {
  const job = await read(f, jobId), left = job.due_at - Date.now();
  assert.deepEqual([job.phase, job.error_code], [phase, "publication_permission_ended"]);
  assert.ok(left > FIFTEEN_MINUTES - 60_000 && left <= FIFTEEN_MINUTES, `looked at again in ${left} ms`);
}
/** Runs `action` just before the nth statement containing `needle` is read. */
function beforeQuery(f: Fixture, needle: string, nth: number, action: () => Promise<void> | void) {
  const { env } = f.application, original = env.DB;
  let seen = 0;
  const statement = (target: D1PreparedStatement): D1PreparedStatement => new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      if (name === "bind") return (...values: unknown[]) => statement(object.bind(...values));
      if (name !== "all" && name !== "first") return typeof value === "function" ? value.bind(object) : value;
      return async (...args: unknown[]) => {
        if (++seen === nth) await action();
        return (value as (...args: unknown[]) => Promise<unknown>).apply(object, args);
      };
    },
  });
  const wrap = <T extends object>(target: T): T => new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      if (typeof value !== "function") return value;
      if (name === "withSession") return (...args: unknown[]) => wrap(value.apply(object, args));
      if (name === "prepare") return (sql: string) => sql.includes(needle) ? statement(value.call(object, sql)) : value.call(object, sql);
      return value.bind(object);
    },
  });
  env.DB = wrap(original);
  return { get seen() { return seen; }, restore: () => { env.DB = original; } };
}
/** What this song asked of the community's own pin service. The question for free
 * room, asked before a song is stored, uploads nothing and is passed on. */
function pinCalls(f: Fixture) {
  const { env } = f.application, service = env.COMMUNITY_PIN_SERVICE!;
  const calls = { losing: false, uploads: 0, lookups: [] as number[] };
  env.COMMUNITY_PIN_SERVICE = {
    fetch: async (request: Request) => {
      const path = new URL(request.url).pathname, status = path.endsWith("/status");
      if (path === MEDIA_ROOM_PATH) return service.fetch(request);
      if (!status) calls.uploads++;
      if (!status && calls.losing) throw new Error("connection lost");
      const response = await service.fetch(request);
      if (status) calls.lookups.push(response.status);
      return response;
    },
  } as Fetcher;
  return calls;
}
const at = (phase: string) => (job: Job) => job.phase === phase;

test("an open upload the pin service never received waits after the end", { timeout: 240_000 }, async (t) => {
  const { f, owner, end, reached } = await setUp(t), calls = pinCalls(f);
  calls.losing = true;
  const jobId = await songUntil(f, owner, reached, (job) =>
    job.phase === "uncertain" && JSON.parse(job.progress_json).resumePhase === "pin_audio");
  assert.ok(calls.uploads > 0, "an upload was tried");
  await until(end + 1000);
  Object.assign(calls, { losing: false, uploads: 0, lookups: [] });
  const sent = f.effects.pinAdds;
  for (let i = 0; i < 5 && (await read(f, jobId)).error_code !== "publication_permission_ended"; i++)
    await deliver(f, jobId).catch(() => {});
  assert.ok(calls.lookups.length > 0 && calls.lookups.every((status) => status === 404), "the service does not know it");
  await assertWaits(f, jobId, "pin_audio");
  assert.deepEqual([calls.uploads, f.effects.pinAdds], [0, sent], "nothing is sent");

  await f.installOwnerWindow({ validFrom: end / 1000, expiresAt: end / 1000 + 3600 });
  await deliver(f, jobId);
  assert.deepEqual(await state(f, jobId), ["pin_audio", "publication_upload_unclear"]);
});

test("the end between the readiness check and the purchase leaves the upload unsent and the song waiting", { timeout: 240_000 }, async (t) => {
  const { f, owner, end, grant, reached } = await setUp(t);
  const jobId = await songUntil(f, owner, reached, at("pin_audio")), sent = f.effects.pinAdds;
  let asked = 0, spare = 0;
  await until(end - 10_000);
  f.pinner.grantCheck = async () => {
    asked++;
    spare ||= end - realNow();
    await until(end + 1000);
  };
  await deliver(f, jobId).catch(() => {});
  assert.ok(asked > 0, "its own pin service was about to buy");
  assert.ok(spare > 0, "SETUP TOO SLOW: the purchase was reached only after the end. Nothing was tested.");
  await assertWaits(f, jobId, "pin_audio");
  assert.equal(f.effects.pinAdds, sent, "nothing is bought");
  assert.equal((await f.localPin(jobId, "audio"))?.state, "prepared");
  // Today's truth, not the goal: its budget stays held in the old window.
  // Part 2 settles this, and then this expectation has to change.
  assert.deepEqual(await f.localPinHolds(jobId, "audio"), [
    { reservation_id: ":adds", ...ownerBudgetKey(grant, "pin_adds"), status: "reserved" },
    { reservation_id: ":bytes", ...ownerBudgetKey(grant, "pin_bytes"), status: "reserved" },
  ]);
});

test("the end at the last check before a recognition request sends none", { timeout: 240_000 }, async (t) => {
  const { f, owner, end, reached } = await setUp(t), { env } = f.application;
  const jobId = await songUntil(f, owner, reached, at("catalog_reserve")), transport = env.CATALOG_TRANSPORT!;
  const requests: string[] = [];
  env.CATALOG_TRANSPORT = (request) => {
    requests.push(new URL(request.url).pathname);
    return transport(request);
  };
  let spare = 0;
  await until(end - 10_000);
  // The lease is read once before the request is built and once more in
  // beforeCatalogDispatch, after the owner was proved.
  const fence = beforeQuery(f, "e.step='catalog_reserve' AND e.result_json=?", 2, async () => {
    spare = end - realNow();
    await until(end + 1000);
  });
  await deliver(f, jobId).catch(() => {});
  fence.restore();
  assert.ok(fence.seen >= 2, "it came to the last check");
  assert.ok(spare > 0, "SETUP TOO SLOW: the last check was reached only after the end. Nothing was tested.");
  assert.deepEqual(requests.filter((path) => !path.endsWith("/status")), []);
  await assertWaits(f, jobId, "catalog_reserve");
});

for (const [open, wanted] of [
  ["whose recognition was answered but not read", (job: Job) => job.phase === "uncertain" && JSON.parse(job.progress_json).resumePhase === "catalog_reserve"],
  ["with nothing open", at("pin_audio")],
] as const) test(`a proven renewal ends a waiting song ${open}, and its author posts the same recording again`, { timeout: 300_000 }, async (t) => {
  const { f, owner, end, reached } = await setUp(t), { env } = f.application;
  const calls = pinCalls(f), jobId = await songUntil(f, owner, reached, wanted), jobs = env.JOBS;
  await until(end + 1000);
  await deliver(f, jobId);
  if (open !== "with nothing open") {
    // The answer from before the end is taken; its next step may not begin.
    assert.deepEqual(await state(f, jobId), ["pin_audio", null]);
    await deliver(f, jobId);
  }
  await assertWaits(f, jobId, "pin_audio");
  assert.equal(calls.uploads, 0, "nothing is uploaded after the end");
  const woken: string[] = [];
  const sweep = async () => {
    woken.length = 0;
    env.JOBS = { send: async (job: { jobId: string }) => { woken.push(job.jobId); } } as unknown as typeof jobs;
    // Other work of the sweep may report its own errors.
    await communityScheduled(env).catch(() => {});
    env.JOBS = jobs;
    return woken.includes(jobId);
  };
  assert.equal(await sweep(), false, "nobody looks before there is a permission");
  await f.installOwnerWindow({ validFrom: end / 1000, expiresAt: end / 1000 + 3600 });
  assert.equal(await sweep(), true);

  // No Directory at all, and then none only for the proof behind the ending.
  const waiting = await read(f, jobId);
  await f.setAuthority("unavailable");
  await deliver(f, jobId).catch(() => {});
  assert.deepEqual(await read(f, jobId), waiting, "nothing is decided without the Directory");
  f.chain.unavailable(false);
  const gate = beforeQuery(f, "SELECT step,status,prepared_json FROM external_operations", 1, () => f.chain.unavailable(true));
  await deliver(f, jobId).catch(() => {});
  gate.restore();
  assert.equal(gate.seen, 1, "it came to the decision");
  assert.deepEqual(await read(f, jobId), waiting, "an unproven renewal ends nothing");
  f.chain.unavailable(false);
  assert.equal(await sweep(), true, "it is looked at again");

  await deliver(f, jobId);
  assert.deepEqual(await state(f, jobId), ["failed", "publication_permission_renewed"]);
  const again = await f.publish(owner);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, jobId);
});

test("a post sent before the end keeps its own outcome", { timeout: 240_000 }, async (t) => {
  const { f, owner, end, reached } = await setUp(t);
  const { jobId } = await f.publish(owner, { stopAfterLostBroadcast: true });
  reached("the sent post");
  const sent = f.effects.broadcasts;
  assert.equal(sent, 1);
  await until(end + 1000);
  f.chain.unavailable(false);
  const codes: unknown[] = [];
  for (let i = 0; i < 6 && !["catalog_confirm", "published"].includes((await read(f, jobId)).phase); i++) {
    await f.chain.mine();
    await deliver(f, jobId).catch(() => {});
    codes.push(await state(f, jobId));
  }
  assert.ok(["catalog_confirm", "published"].includes((await read(f, jobId)).phase), JSON.stringify(codes));
  assert.ok(!JSON.stringify(codes).includes("publication_permission_ended"), "it never waits for the permission");
  assert.equal((await f.operations(jobId)).find((row) => row.step === "publication")?.status, "confirmed");
  assert.equal(f.effects.broadcasts, sent, "it is not sent again");
});

for (const step of ["catalog_reserve", "publication"] as const)
  test(`a database clock ahead of this process at ${step} sends nothing and ends nothing`, { timeout: 240_000 }, async (t) => {
    // This process is 25 seconds behind the database for the whole test.
    t.mock.method(Date, "now", () => realNow() - 25_000);
    const { f, owner, end, reached } = await setUp(t);
    const jobId = await songUntil(f, owner, reached, at(step));
    await until(end + 1000);
    const before = { ...f.effects };
    await deliver(f, jobId).catch(() => {});
    assert.ok(Date.now() < end, "this process still counts the permission as valid");
    const first = await state(f, jobId);
    if (step === "catalog_reserve")
      assert.equal(await f.application.db.prepare("SELECT count(*) AS n FROM spending_reservations WHERE asset='recognition_requests'").first("n"), 0,
        "the database refused its charge");
    await until(end + 27_000);
    await deliver(f, jobId).catch(() => {});
    const last = await state(f, jobId);
    t.diagnostic(`${step}: ${JSON.stringify({ first, last, operation: (await f.operations(jobId) as (ExternalOperation & { error_code: string | null })[])
      .filter((row) => row.step === step)
      .map(({ status, error_code, prepared_json }) => ({ status, error_code, signed: prepared_json !== null })) })}`);
    assert.deepEqual(f.effects, before, "nothing leaves this server");
    assert.ok(!["failed", "held", "published"].includes(last[0]!));
    if (step === "catalog_reserve") return assertWaits(f, jobId, step);
    // Outside part 1: what becomes of a post that is signed and was never sent.
    await f.installOwnerWindow({ validFrom: end / 1000, expiresAt: end / 1000 + 3600 });
    const later: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      await deliver(f, jobId).catch((error: unknown) => { later.push(String(error)); });
      later.push(await state(f, jobId));
    }
    t.diagnostic(`after the renewal: ${JSON.stringify(later)}, sent ${f.effects.broadcasts - before.broadcasts}`);
  });
