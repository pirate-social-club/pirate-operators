import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { canonical, CommunityError, hashJson } from "../packages/community/common.ts";
import { loadJob as storedJob, type ExternalOperation, type PublicationJob } from "../packages/community/publication-store.ts";
import { ownerGrantDigest, validateOwnerGrant } from "../packages/release/owner-grant.ts";
import { recoverCommunityJobs, runCommunityJob } from "../services/community-jobs.ts";
import { permissionGate, watchPermission } from "../services/publication-permission-gate.ts";
import type { PublicationDriver } from "../packages/community/publication.ts";
import { ownerController } from "./fixtures/recognition-community.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { submit } from "./recognition-reservation-helpers.ts";

type Fixture = Awaited<ReturnType<typeof reservationFixture>>;
const unsignedSteps = ["catalog_reserve", "pin_audio", "pin_manifest", "publication"] as const;

const loadJob = async (db: D1Database, id: string) =>
  await storedJob(db, id) as PublicationJob & { error_code: string | null };

async function round(f: Fixture, jobId: string) {
  const app = f.apps[0]!;
  await f.recoverShared();
  for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
  app.f.posts.mine();
  await app.deliver(jobId);
  return loadJob(app.f.community.db, jobId);
}
/** A refused step keeps its lease until the lease runs out, so a stopped clock
 * would let only the first attempt through. */
async function laterRound(t: TestContext, f: Fixture, jobId: string) {
  const { lease_until } = await loadJob(f.apps[0]!.f.community.db, jobId);
  t.mock.timers.tick(Math.max(60_000, lease_until - Date.now() + 1));
  return round(f, jobId);
}
async function songAt(f: Fixture, step: string) {
  const { jobId } = await submit(f), db = f.apps[0]!.f.community.db;
  let job = await loadJob(db, jobId);
  for (let i = 0; i < 30 && job.phase !== step; i++) job = await round(f, jobId);
  assert.equal(job.phase, step, "the song reaches the step before its permission ends");
  return jobId;
}
async function attempts(f: Fixture, jobId: string) {
  return (await f.apps[0]!.f.community.db.prepare("SELECT attempts FROM publication_jobs WHERE job_id=?")
    .bind(jobId).first<{ attempts: number }>())!.attempts;
}
async function dueAt(f: Fixture, jobId: string) {
  return (await f.apps[0]!.f.community.db.prepare("SELECT due_at FROM publication_jobs WHERE job_id=?")
    .bind(jobId).first<{ due_at: number }>())!.due_at;
}
/** The author may not push a waiting song on: that would drop its code and wait. */
async function assertNotResumable(f: Fixture, jobId: string, code: string) {
  const app = f.apps[0]!, db = app.f.community.db, before = await loadJob(db, jobId);
  assert.deepEqual([before.phase, before.error_code], ["uncertain", code], "only an uncertain song could be resumed at all");
  const session = await app.signIn(), remote = app.f.remoteRequests(), asked = { ...f.counts };
  const response = await session.write(`/api/jobs/${jobId}/resume`, "POST", "{}", { "content-type": "application/json" });
  assert.equal(response.status, 409);
  assert.match(await response.text(), new RegExp(`"${code}"`), "the refusal names the code its author sees");
  assert.deepEqual(await loadJob(db, jobId), before, "code, due time, lease and every other field stay");
  assert.deepEqual([app.f.remoteRequests(), f.counts], [remote, asked], "no service is asked");
}
/** Runs `other` once, just before the first statement containing `needle` runs. */
function interrupted(db: D1Database, needle: string, other: () => Promise<void>) {
  let done = false;
  const statement = (target: D1PreparedStatement): D1PreparedStatement => new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name, object);
      if (name === "bind") return (...values: unknown[]) => statement(object.bind(...values));
      if (name !== "run" && name !== "first") return typeof value === "function" ? value.bind(object) : value;
      return async (...args: unknown[]) => {
        if (!done) { done = true; await other(); }
        return (value as (...args: unknown[]) => Promise<unknown>).apply(object, args);
      };
    },
  });
  return {
    ran: () => done,
    db: new Proxy(db, {
      get(object, name) {
        if (name === "prepare") return (sql: string) => sql.includes(needle) ? statement(object.prepare(sql)) : object.prepare(sql);
        const value = Reflect.get(object, name, object);
        return typeof value === "function" ? value.bind(object) : value;
      },
    }),
  };
}
/** The ids the minute sweep would wake, without waking them. */
async function swept(f: Fixture, permitted: boolean) {
  const ids: string[] = [];
  await recoverCommunityJobs(f.apps[0]!.f.community.db,
    { send: async (message) => { ids.push((message as { jobId: string }).jobId); } }, Date.now(), permitted);
  return ids;
}
async function operations(f: Fixture, jobId: string) {
  return (await f.apps[0]!.f.community.db
    .prepare("SELECT step,status,prepared_json FROM external_operations WHERE job_id=? ORDER BY step")
    .bind(jobId).all<{ step: string; status: string; prepared_json: string | null }>()).results;
}
/** Every clock on this path is this process's own. None reads the database's. */
function endPermission(t: TestContext, f: Fixture) {
  t.mock.timers.enable({ apis: ["Date"], now: (f.apps[0]!.f.grant.expiresAt + 60) * 1000 });
}
async function assertWaiting(t: TestContext, f: Fixture, jobId: string, step: string) {
  const app = f.apps[0]!, before = { ...f.counts }, remote = app.f.remoteRequests();
  const tried = await attempts(f, jobId);
  for (let i = 0; i < 3; i++) {
    const job = await laterRound(t, f, jobId);
    assert.deepEqual([job.phase, job.error_code], [step, "publication_permission_ended"]);
    assert.equal(await dueAt(f, jobId), Date.now() + 15 * 60_000, "each round really looked at the song");
  }
  assert.equal(await attempts(f, jobId), tried, "the permission is asked before a lease is taken");
  assert.deepEqual(f.counts, before, "nothing is asked of the recognition provider");
  assert.equal(app.f.remoteRequests(), remote, "nothing leaves for the managed service");
  const rows = await operations(f, jobId);
  assert.deepEqual(rows.filter((row) => row.status === "failed"), [], "no refusal is saved as an outcome");
  assert.equal(rows.find((row) => row.step === "publication")?.prepared_json ?? null, null, "nothing is signed");
}
/** The same owner, configuration and publisher under the following window. */
async function renewPermission(
  f: Fixture,
  { validFrom = f.apps[0]!.f.grant.expiresAt, maximumTotalFee }: { validFrom?: number; maximumTotalFee?: string } = {},
) {
  const { ports, canonicalPorts, grant, ownerAuthorization } = f.apps[0]!.f;
  const window = { validFrom, expiresAt: grant.expiresAt + 3600 };
  const draft = { ...grant, ...window };
  const next = validateOwnerGrant({ ...draft, sha256: ownerGrantDigest(draft) });
  const authorization = { ...ownerAuthorization.authorization, ...window };
  const signed = {
    authorization,
    signature: await ownerController.signMessage({ message: { raw: hashJson(authorization) as `0x${string}` } }),
  };
  Object.assign(ports.release, { ownerGrant: next, grantHash: next.sha256 });
  Object.assign(ports.posting, { ownerGrant: next, bounds: {
    ...ports.posting.bounds,
    ...(maximumTotalFee ? { maximumTotalFee } : {}),
    period: `owner-${next.validFrom}-${next.expiresAt}`,
    expiresAt: next.expiresAt,
  } });
  Object.assign(ports, { ownerAuthorization: signed });
  Object.assign(ports.catalog!, { ownerAuthorization: async () => signed });
  Object.assign(canonicalPorts, { ownerAuthorization: async () => signed });
  // The managed service, the pin service, the shared catalogue and the settings
  // the scheduler reads follow the same renewal.
  Object.assign(f.apps[0]!.f.managed.config, { ownerGrant: next });
  Object.assign(f.apps[0]!.f.ownerService, { ownerGrant: next });
  Object.assign(f.apps[0]!.env, { OWNER_GRANT_JSON: JSON.stringify(next), OWNER_AUTHORIZATION_JSON: JSON.stringify(signed) });
  f.grants.set(grant.communityId, next);
}

for (const step of unsignedSteps) {
  test(`an unsigned song at ${step} waits when its permission ends and never fails for it`, async (t) => {
    const f = await reservationFixture();
    try {
      const jobId = await songAt(f, step);
      endPermission(t, f);
      await assertWaiting(t, f, jobId, step);
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });

  test(`an unsigned song at ${step} ends after the renewal so that its author can start again`, async (t) => {
    const f = await reservationFixture();
    try {
      const jobId = await songAt(f, step);
      endPermission(t, f);
      await round(f, jobId);
      const refused = await attempts(f, jobId);
      await renewPermission(f);
      const remote = f.apps[0]!.f.remoteRequests();
      let job = await laterRound(t, f, jobId);
      for (let i = 0; i < 3 && job.phase !== "failed"; i++) job = await laterRound(t, f, jobId);
      assert.deepEqual([job.phase, job.error_code], ["failed", "publication_permission_renewed"]);
      assert.equal(await attempts(f, jobId), refused, "no step of it runs under the new permission");
      job = await laterRound(t, f, jobId);
      assert.deepEqual([job.phase, job.error_code], ["failed", "publication_permission_renewed"], "it stays ended");
      assert.equal(f.apps[0]!.f.remoteRequests(), remote, "nothing leaves under the new permission");
      assert.equal((await operations(f, jobId)).find((row) => row.step === "publication")?.prepared_json ?? null, null);
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });
}

test("a permission that ends inside an upload makes the song wait and does not hold it", async (t) => {
  const f = await reservationFixture();
  try {
    const jobId = await songAt(f, "pin_audio"), { client } = f.apps[0]!.f.ports.release;
    const transport = client.transport!, end = f.apps[0]!.f.grant.expiresAt * 1000;
    let ended = false;
    // Sent ten seconds before the end and read one second after it. The signed
    // request lives 300 s, so the permission is what the service can refuse.
    t.mock.timers.enable({ apis: ["Date"], now: end - 10_000 });
    client.transport = (request) => {
      if (!ended && new URL(request.url).pathname === "/v1/owner-releases/pin") {
        ended = true;
        t.mock.timers.setTime(end + 1000);
      }
      return transport(request);
    };
    const job = await round(f, jobId);
    assert.ok(ended, "the permission ends after the step has begun");
    assert.deepEqual([job.phase, job.error_code], ["pin_audio", "publication_permission_ended"]);
    assert.deepEqual((await operations(f, jobId)).filter((row) => row.status === "failed"), []);
    // Its upload is still open, so a renewal may not end it before that is settled.
    const db = f.apps[0]!.f.community.db;
    const holds = () => db.prepare("SELECT * FROM spending_reservations ORDER BY reservation_id,asset").all().then((all) => all.results);
    const held = await holds(), open = await operations(f, jobId);
    await renewPermission(f);
    for (let i = 0; i < 2; i++) {
      const after = await laterRound(t, f, jobId);
      assert.deepEqual([after.phase, after.error_code], ["pin_audio", "publication_upload_unclear"]);
      assert.equal(await dueAt(f, jobId), Date.now() + 15 * 60_000);
      assert.deepEqual(await swept(f, true), [], "a valid permission does not wake it every minute");
    }
    t.mock.timers.tick(15 * 60_000);
    assert.deepEqual(await swept(f, true), [jobId], "it is looked at again after the wait");
    assert.deepEqual(await operations(f, jobId), open);
    assert.deepEqual(await holds(), held, "no money moves");
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

test("a service whose clock is a few seconds ahead makes the song wait too", async (t) => {
  const f = await reservationFixture();
  try {
    const jobId = await songAt(f, "pin_audio"), { client } = f.apps[0]!.f.ports.release;
    const transport = client.transport!, end = f.apps[0]!.f.grant.expiresAt * 1000;
    let refused = 0;
    t.mock.timers.enable({ apis: ["Date"], now: end - 10_000 });
    client.transport = async (request) => {
      if (new URL(request.url).pathname !== "/v1/owner-releases/pin") return transport(request);
      refused++;
      t.mock.timers.setTime(end + 1000);
      try {
        return await transport(request);
      } finally {
        t.mock.timers.setTime(end - 5000);
      }
    };
    const job = await round(f, jobId);
    assert.ok(refused > 0, "the service was asked");
    assert.ok(Date.now() < end, "the community's own permission has not ended yet");
    assert.deepEqual([job.phase, job.error_code], ["pin_audio", "publication_permission_ended"]);
    assert.deepEqual((await operations(f, jobId)).filter((row) => row.status === "failed"), []);
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

// A renewal with other limits is not the terms this song was accepted under.
for (const open of [false, true]) {
  test(`a renewal with another fee limit ${open ? "waits for a request that is still open" : "ends the song visibly"}`, async (t) => {
    const f = await reservationFixture();
    try {
      let jobId: string;
      if (open) {
        jobId = (await submit(f)).jobId;
        await f.apps[0]!.deliver(jobId);
        const begun = (await operations(f, jobId)).find((row) => row.step === "catalog_reserve");
        assert.ok(begun && ["running", "uncertain"].includes(begun.status), `its request is open: ${begun?.status}`);
      } else jobId = await songAt(f, "pin_audio");
      endPermission(t, f);
      await laterRound(t, f, jobId);
      const before = await operations(f, jobId), tried = await attempts(f, jobId);
      await renewPermission(f, { maximumTotalFee: "29999999999999" });
      const job = await laterRound(t, f, jobId), after = await operations(f, jobId);
      assert.equal(await attempts(f, jobId), tried, "no step of it runs under other limits");
      if (open) {
        assert.notEqual(job.phase, "failed");
        assert.equal(job.error_code, "publication_upload_unclear");
        await assertNotResumable(f, jobId, "publication_upload_unclear");
        assert.deepEqual(after, before);
      } else {
        assert.deepEqual([job.phase, job.error_code], ["failed", "publication_configuration_outdated"]);
        assert.deepEqual(after.filter((row) => !["confirmed", "failed"].includes(row.status)), [], "nothing stays open");
        const { cookie } = await f.apps[0]!.signIn();
        const answer = await (await f.apps[0]!.call(`/api/jobs/${jobId}`, { headers: { cookie } })).json() as Record<string, unknown>;
        assert.deepEqual([answer.phase, answer.errorCode, answer.resumable, answer.catalog],
          ["failed", "publication_configuration_outdated", false, undefined]);
      }
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });
}

// These hold today. They keep the ending after a renewal from reaching further.
for (const [name, change] of [
  ["begins earlier than the stored one", (start: number) => ({ validFrom: start - 60 })],
  ["begins with the stored one", (start: number) => ({ validFrom: start })],
] as const) {
  test(`a permission that ${name} is not taken for a renewal`, async (t) => {
    const f = await reservationFixture();
    try {
      const jobId = await songAt(f, "pin_audio");
      endPermission(t, f);
      await round(f, jobId);
      const refused = await attempts(f, jobId);
      await renewPermission(f, change(f.apps[0]!.f.grant.validFrom));
      const job = await laterRound(t, f, jobId);
      assert.ok((await attempts(f, jobId)) > refused, "the song is really tried again");
      assert.equal(job.phase, "pin_audio");
      assert.notEqual(job.error_code, "publication_permission_renewed");
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });
}

test("a renewal that has not begun yet leaves the song waiting", async (t) => {
  const f = await reservationFixture();
  try {
    const jobId = await songAt(f, "pin_audio");
    endPermission(t, f);
    await renewPermission(f, { validFrom: f.apps[0]!.f.grant.expiresAt + 1800 });
    const job = await round(f, jobId);
    assert.deepEqual([job.phase, job.error_code], ["pin_audio", "publication_permission_ended"]);
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

test("twelve waiting songs do not keep a posted song from its catalogue entry", async (t) => {
  const f = await reservationFixture();
  try {
    const app = f.apps[0]!, posted = await songAt(f, "catalog_confirm"), waiting: string[] = [];
    for (let i = 0; i < 12; i++) waiting.push((await submit(f)).jobId);
    endPermission(t, f);
    for (const id of waiting) await app.deliver(id);
    assert.deepEqual((await swept(f, false)).filter((id) => waiting.includes(id)), [], "a waiting song is left alone for a while");
    // All of them are due again, and older than the posted song.
    t.mock.timers.tick(16 * 60_000);
    assert.ok((await swept(f, false)).includes(posted), "the posted song keeps its place");
    let job = await loadJob(app.f.community.db, posted);
    for (let i = 0; i < 12 && job.phase !== "published"; i++) job = await laterRound(t, f, posted);
    assert.equal(job.phase, "published");
    for (const id of waiting) await app.deliver(id);
    await renewPermission(f);
    assert.deepEqual((await swept(f, true)).sort(), [...waiting].sort(), "all are looked at at once after the renewal");
    for (const id of waiting) {
      await app.deliver(id);
      const ended = await loadJob(app.f.community.db, id);
      assert.deepEqual([ended.phase, ended.error_code], ["failed", "publication_permission_renewed"]);
    }
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

for (const step of ["catalog_reserve", "pin_audio"] as const) {
  test(`the author learns of the end at ${step} and posts the same recording under the next permission`, async (t) => {
    const f = await reservationFixture();
    try {
      const app = f.apps[0]!;
      let jobId: string;
      if (step === "catalog_reserve") {
        // Asked once, and the recognition service has not decided yet.
        jobId = (await submit(f)).jobId;
        await app.deliver(jobId);
        const begun = (await operations(f, jobId)).find((row) => row.step === step);
        assert.ok(begun && ["running", "uncertain"].includes(begun.status), `its request is open: ${begun?.status}`);
      } else jobId = await songAt(f, step);
      endPermission(t, f);
      const { cookie } = await app.signIn();
      const answer = async () => {
        const response = await app.call(`/api/jobs/${jobId}`, { headers: { cookie } });
        assert.equal(response.status, 200, await response.clone().text());
        return await response.json() as { phase: string; errorCode: string | null; resumable: boolean; catalog?: unknown };
      };
      await laterRound(t, f, jobId);
      const paused = await answer();
      assert.deepEqual([paused.errorCode, paused.resumable], ["publication_permission_ended", false]);
      if (step === "catalog_reserve") await assertNotResumable(f, jobId, "publication_permission_ended");
      await renewPermission(f);
      await laterRound(t, f, jobId);
      const ended = await answer();
      assert.deepEqual([ended.phase, ended.errorCode, ended.resumable], ["failed", "publication_permission_renewed", false]);
      assert.equal(ended.catalog, undefined, "no catalogue entry is announced any more");
      const again = (await submit(f)).jobId;
      let job = await loadJob(app.f.community.db, again);
      for (let i = 0; i < 45 && !["published", "held", "failed"].includes(job.phase); i++) job = await laterRound(t, f, again);
      assert.deepEqual([job.phase, job.error_code], ["published", null]);
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });
}

test("the gate and the watch follow the job's own clock and notice a thrown refusal", async () => {
  const f = await reservationFixture();
  try {
    const { ports, community, grant } = f.apps[0]!.f, jobId = await songAt(f, "pin_audio");
    const job = await loadJob(community.db, jobId), late = (grant.expiresAt + 1) * 1000;
    assert.ok(Date.now() < grant.expiresAt * 1000, "by this process's clock the permission is still valid");
    const moved = { ...ports, clock: { now: () => late } };
    const refusal = new CommunityError("owner_authorization_outside_window", 403);
    const driver = { reconcile: async () => { throw refusal; } } as unknown as PublicationDriver;
    const operation = (step: string) => ({ step }) as ExternalOperation;
    const watch = watchPermission(moved, driver);
    await assert.rejects(watch.driver.reconcile(operation("publication"), job), refusal);
    assert.equal(watch.endedIn("publication"), false, "a signed post keeps its own outcome");
    await assert.rejects(watch.driver.reconcile(operation("pin_audio"), job), refusal);
    assert.equal(watch.endedIn("pin_audio"), true);
    const valid = watchPermission(ports, driver);
    await assert.rejects(valid.driver.reconcile(operation("pin_audio"), job), refusal);
    assert.equal(valid.endedIn("pin_audio"), false, "the same refusal long before the end is no end");
    assert.deepEqual(await permissionGate(moved, job, late), { phase: "pin_audio", code: "publication_permission_ended" });
    assert.equal(await dueAt(f, jobId), late + 15 * 60_000);
  } finally {
    await f.dispose();
  }
});

for (const door of ["a second worker", "the author's resume"] as const) {
  test(`a wait set between the check and the write is not cleared by ${door}`, async () => {
    const f = await reservationFixture();
    try {
      const app = f.apps[0]!, db = app.f.community.db, { jobId } = await submit(f);
      await app.deliver(jobId);
      const open = await loadJob(db, jobId), late = (app.f.grant.expiresAt + 1) * 1000;
      assert.equal(open.phase, "uncertain", "its request is open and it could be resumed");
      const { write } = await app.signIn();
      // The other worker's clock has passed the end; this one asked just before.
      const wait = async () => {
        assert.deepEqual(await permissionGate({ ...app.f.ports, clock: { now: () => late } }, open, late),
          { phase: "uncertain", code: "publication_permission_ended" });
      };
      const remote = app.f.remoteRequests(), asked = { ...f.counts };
      const race = interrupted(db, "SET phase=?,due_at=?,error_code=NULL", wait);
      if (door === "a second worker") {
        const phase = await runCommunityJob({ ...app.f.ports, db: race.db },
          { send: async () => assert.fail("a waiting song is not woken") }, jobId);
        assert.equal(phase, "uncertain");
      } else {
        app.env.DB = race.db;
        try {
          const response = await write(`/api/jobs/${jobId}/resume`, "POST", "{}", { "content-type": "application/json" });
          assert.equal(response.status, 409);
          assert.match(await response.text(), /"publication_permission_ended"/);
        } finally {
          app.env.DB = db;
        }
      }
      assert.ok(race.ran(), "the other worker really came between");
      const after = await loadJob(db, jobId);
      assert.deepEqual([after.phase, after.error_code, after.revision, after.lease_token, after.lease_until],
        ["uncertain", "publication_permission_ended", open.revision, open.lease_token, open.lease_until]);
      assert.equal(await dueAt(f, jobId), late + 15 * 60_000);
      assert.deepEqual([app.f.remoteRequests(), f.counts], [remote, asked], "no service is asked");
    } finally {
      await f.dispose();
    }
  });
}

test("a posted song whose proof is refused after the end keeps its own answer", async (t) => {
  const f = await reservationFixture();
  try {
    const app = f.apps[0]!, db = app.f.community.db, jobId = await songAt(f, "catalog_confirm");
    const { client } = app.f.ports.posting, getBlock = client.getBlock.bind(client);
    // Its block lies after the end, so the old window cannot prove the post.
    Object.assign(client, {
      getBlock: async (args: Parameters<typeof getBlock>[0]) =>
        ({ ...await getBlock(args), timestamp: BigInt(app.f.grant.expiresAt + 10) }),
    });
    endPermission(t, f);
    const before = await loadJob(db, jobId), broadcasts = await operations(f, jobId);
    await assert.rejects(
      runCommunityJob(app.f.ports, { send: async () => {} }, jobId),
      (error: unknown) => error instanceof CommunityError && error.code === "owner_authorization_outside_window",
    );
    const after = await loadJob(db, jobId);
    assert.deepEqual([after.phase, after.error_code, after.revision], ["catalog_confirm", before.error_code, before.revision]);
    assert.deepEqual((await operations(f, jobId)).filter((row) => row.step === "publication"),
      broadcasts.filter((row) => row.step === "publication"), "its post is untouched");
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

test("the watch passes every answer of admission and catalog_confirm on unchanged", async () => {
  const f = await reservationFixture();
  try {
    const { ports, community, grant } = f.apps[0]!.f, job = await loadJob(community.db, (await submit(f)).jobId);
    const late = { ...ports, clock: { now: () => (grant.expiresAt + 1) * 1000 } };
    const refusal = new CommunityError("owner_authorization_outside_window", 403);
    const held = { kind: "held", providerId: "service", code: "owner_grant_outside_window", value: {} } as const;
    const fails = async () => { throw refusal; }, holds = async () => held;
    for (const step of ["admission", "catalog_confirm"]) {
      const operation = { step } as ExternalOperation, at = { ...job, phase: step };
      const throwing = watchPermission(late, { prepare: fails, execute: fails, reconcile: fails } as unknown as PublicationDriver);
      for (const call of ["prepare", "execute", "reconcile"] as const)
        await assert.rejects(throwing.driver[call](operation, at), (error) => error === refusal);
      const holding = watchPermission(late, { execute: holds, reconcile: holds } as unknown as PublicationDriver);
      assert.equal(await holding.driver.execute(operation, at), held);
      assert.equal(await holding.driver.reconcile(operation, at), held);
      assert.deepEqual([throwing.endedIn(step), holding.endedIn(step)], [false, false]);
    }
  } finally {
    await f.dispose();
  }
});

/** Uploads of this song are lost on the way there, or only their answers are. */
function losePins(f: Fixture, lost: "request" | "answer") {
  const { client } = f.apps[0]!.f.ports.release, transport = client.transport!;
  const state = { losing: true, uploads: 0 };
  client.transport = async (request) => {
    if (new URL(request.url).pathname !== "/v1/owner-releases/pin") return transport(request);
    state.uploads++;
    if (!state.losing) return transport(request);
    if (lost === "answer") await transport(request);
    throw new Error("connection lost");
  };
  return state;
}
async function openUpload(f: Fixture, jobId: string) {
  const job = await round(f, jobId), pin = (await operations(f, jobId)).find((row) => row.step === "pin_audio");
  assert.deepEqual([job.phase, pin?.status], ["uncertain", "uncertain"], "its upload is open");
}

for (const ended of [true, false]) {
  test(`an open upload the service does not know ${ended ? "waits after the end" : "does not wait while only the service is down"}`, async (t) => {
    const f = await reservationFixture();
    try {
      const jobId = await songAt(f, "pin_audio"), pins = losePins(f, "request"), end = f.apps[0]!.f.grant.expiresAt * 1000;
      await openUpload(f, jobId);
      pins.losing = false;
      pins.uploads = 0;
      if (ended) endPermission(t, f);
      else {
        // Close to the end, yet still before it: another reason must stay one.
        t.mock.timers.enable({ apis: ["Date"], now: end - 5000 });
        f.apps[0]!.f.ports.checkServices = async () => { throw new CommunityError("release_service_unavailable", 503); };
      }
      const job = await round(f, jobId);
      if (ended) {
        assert.deepEqual([job.phase, job.error_code], ["pin_audio", "publication_permission_ended"]);
        assert.equal(await dueAt(f, jobId), Date.now() + 15 * 60_000);
      } else {
        assert.equal(job.phase, "uncertain");
        assert.notEqual(job.error_code, "publication_permission_ended");
      }
      assert.equal(pins.uploads, 0, "nothing is sent");
    } finally {
      t.mock.timers.reset();
      await f.dispose();
    }
  });
}

test("an upload that had arrived is still taken after the end, and the next step waits", async (t) => {
  const f = await reservationFixture();
  try {
    const jobId = await songAt(f, "pin_audio"), pins = losePins(f, "answer");
    await openUpload(f, jobId);
    pins.losing = false;
    pins.uploads = 0;
    endPermission(t, f);
    let job = await round(f, jobId);
    for (let i = 0; i < 4 && job.error_code !== "publication_permission_ended"; i++) job = await laterRound(t, f, jobId);
    assert.deepEqual([job.phase, job.error_code], ["pin_manifest", "publication_permission_ended"]);
    const rows = await operations(f, jobId);
    assert.deepEqual(["pin_audio", "pin_lyrics"].map((step) => rows.find((row) => row.step === step)?.status), ["confirmed", "confirmed"]);
    assert.equal(pins.uploads, 0, "nothing is sent again");
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

test("a saved refusal whose song was not parked yet is still taken after the end", async (t) => {
  const f = await reservationFixture();
  try {
    const db = f.apps[0]!.f.community.db, jobId = await songAt(f, "pin_audio"), code = "funding_cap_exhausted";
    losePins(f, "request");
    await openUpload(f, jobId);
    // Seeded: the state a crash leaves between saving the refusal and parking.
    const result = { kind: "held", providerId: "pin", code, value: { serviceState: "refused", errorCode: code } };
    await db.prepare("UPDATE external_operations SET status='failed',error_code=?,result_json=?,provider_id='pin' WHERE job_id=? AND step='pin_audio'")
      .bind(code, canonical(result), jobId).run();
    endPermission(t, f);
    const job = await round(f, jobId);
    assert.deepEqual([job.phase, job.error_code], ["held", code]);
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});

test("a waiting code never stays on a signed song", async () => {
  const f = await reservationFixture();
  try {
    const app = f.apps[0]!, db = app.f.community.db, jobId = await songAt(f, "publication");
    await app.deliver(jobId);
    const signed = (await operations(f, jobId)).find((row) => row.step === "publication");
    assert.ok(signed?.prepared_json, "its post is signed");
    // Seeded: no path of this version leaves both, and none may stay stuck with it.
    await db.prepare("UPDATE publication_jobs SET phase='publication',error_code='publication_permission_ended',lease_token=NULL,lease_until=0 WHERE job_id=?")
      .bind(jobId).run();
    const late = (app.f.grant.expiresAt + 1) * 1000;
    assert.equal(await permissionGate({ ...app.f.ports, clock: { now: () => late } }, await loadJob(db, jobId), late), null);
    assert.equal((await loadJob(db, jobId)).error_code, null);
    assert.deepEqual((await operations(f, jobId)).find((row) => row.step === "publication"), signed, "its bytes are untouched");
  } finally {
    await f.dispose();
  }
});

test("the real scheduler wakes a waiting song at once after the renewal and not before", async (t) => {
  const f = await reservationFixture();
  try {
    const app = f.apps[0]!, jobId = await songAt(f, "pin_audio");
    // Both are set and valid in themselves, so only the clock says no.
    Object.assign(app.env, { OWNER_GRANT_JSON: JSON.stringify(app.f.grant), OWNER_AUTHORIZATION_JSON: JSON.stringify(app.f.ownerAuthorization) });
    endPermission(t, f);
    await round(f, jobId);
    const woken = async () => {
      app.queue.length = 0;
      await app.recover();
      return app.queue.filter((id) => id === jobId);
    };
    assert.deepEqual(await woken(), [], "its fifteen minutes are respected while no permission is valid");
    await renewPermission(f);
    assert.deepEqual(await woken(), [jobId]);
  } finally {
    t.mock.timers.reset();
    await f.dispose();
  }
});
