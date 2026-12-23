// What posting one song costs in chain reads, and that no effect rests on the
// read its delivery opened with. Real host, community pinner, managed service
// and recognition handlers share one counted RPC gateway in front of Anvil.
import assert from "node:assert/strict";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { canonical } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import {
  canonicalPath,
  signCanonicalRequest,
} from "../packages/recognition/canonical-protocol.ts";
import {
  communityQueue,
  type CommunityDependencies,
} from "../services/community-application.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import {
  enterDelivery,
  runningDeliveryConfiguration,
} from "../services/running-deliveries.ts";
import { ownerSongFixture } from "./fixtures/owner-song-job.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
const installed = { http: true, authorizationVersion: 2, localStorage: true } as const;

/** The step a delivery works on, also when it resumes a parked one. */
async function stepOf(f: Fixture, jobId: string): Promise<string> {
  const job = await loadJob(f.application.db, jobId);
  return job.phase === "uncertain" ? String(JSON.parse(job.progress_json).resumePhase) : job.phase;
}

test("posting a song stays within its chain read budget", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture(installed);
  t.after(f.close);
  const { rpcMethods, documentReads } = f.chain;
  const start = rpcMethods.length;
  await f.application.liveConfiguration();
  const directoryRead = rpcMethods.slice(start);
  // Every ceiling below was set for a Directory read of this size.
  assert.ok(directoryRead.length <= 21, `one Directory read made ${directoryRead.length} calls`);

  const deliveries: Array<{ step: string; next: string; calls: string[]; documents: string[] }> = [];
  const song = await f.publish(await f.login(), {
    async deliver(jobId, run) {
      const step = await stepOf(f, jobId), calls = rpcMethods.length, documents = documentReads.length;
      await run();
      deliveries.push({ step, next: await stepOf(f, jobId), calls: rpcMethods.slice(calls), documents: documentReads.slice(documents) });
    },
  });
  for (const d of deliveries) t.diagnostic(`${d.step} -> ${d.next}: ${d.calls.length} RPC, ${d.documents.length} documents`);
  const of = (...steps: string[]) => deliveries.filter((d) => steps.includes(d.step));
  const calls = (rows: typeof deliveries) => rows.reduce((n, d) => n + d.calls.length, 0);

  const pins = of("pin_audio", "pin_lyrics", "pin_manifest");
  assert.deepEqual(pins.map((d) => `${d.step} -> ${d.next}`), ["pin_audio -> publication"],
    "lyrics and manifest are validated once, beside the audio");
  assert.ok(calls(pins) <= 950, `three pins made ${calls(pins)} RPC calls`);

  const [send, ...rechecks] = of("publication");
  assert.ok(send && send.calls.length <= 320, `the broadcast delivery made ${send?.calls.length} RPC calls`);
  for (const d of rechecks) assert.ok(d.calls.length <= 45, `a posting recheck made ${d.calls.length} RPC calls`);

  // Host side of the reservation, with the callbacks it causes.
  const reserve = of("catalog_reserve"), ready = reserve.at(-1)!;
  assert.ok(reserve.length >= 2);
  assert.ok(reserve[0]!.calls.length <= 210, `the first reservation made ${reserve[0]!.calls.length} RPC calls`);
  assert.ok(ready.calls.length <= 290, `the ready reservation made ${ready.calls.length} RPC calls`);
  for (const d of reserve.slice(1, -1)) assert.ok(d.calls.length <= 225, `a pending reservation made ${d.calls.length} RPC calls`);

  // The last thing before the one send is a complete Directory read.
  const sent = send.calls.indexOf("eth_sendRawTransaction");
  assert.ok(sent > 0);
  assert.equal(send.calls.lastIndexOf("eth_sendRawTransaction"), sent);
  // An unchanged head may skip the event search, so it is left out of both. The
  // installed host resumes from its checkpoint, which adds one block read that
  // the fixture's own read does not make.
  const reads = (methods: string[]) => methods.filter((m) => m !== "eth_getLogs");
  const expected = [...reads(directoryRead), "eth_getBlockByNumber"];
  assert.deepEqual(reads(send.calls.slice(0, sent)).slice(-expected.length).sort(), expected.sort());

  // The host downloads the three files once, before it signs, and not while pinning.
  const files = (await f.operations(song.jobId)).filter((o) => o.step.startsWith("pin_"))
    .map((o) => "/ipfs/" + String(JSON.parse(o.result_json!).pin.uri).slice("ipfs://".length));
  assert.equal(files.length, 3);
  for (const file of files) {
    assert.ok(!pins.some((d) => d.documents.includes(file)), "a pinned file was downloaded by the host while pinning");
    assert.ok(send.documents.includes(file), "a pinned file was not read back before signing");
  }
  assert.deepEqual({ ...f.effects }, { broadcasts: 1, catalogUploads: 1, pinAdds: 3 });

  await t.test("only a live delivery's own read-only callbacks find its opening read", async () => {
    const { db, deployment } = f.application, opening = f.application.configuration();
    const { communityId } = opening, { jobId } = song;
    const row = await db.prepare("SELECT s.post_id FROM media_submissions s WHERE s.submission_id=?").bind(song.submissionId).first<{ post_id: string }>();
    const postId = row!.post_id;
    const lease = (token: string | null, until: number) =>
      db.prepare("UPDATE publication_jobs SET lease_token=?,lease_until=? WHERE job_id=?").bind(token, until, jobId).run();
    const ask = (action: string, body: unknown) => runningDeliveryConfiguration(
      new Request(deployment.origin + canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" }, body: canonical({ payload: { action }, body }),
      }), db, communityId);
    const intent = { schema: "fixture", jobId, postId };
    const readOnly: Array<[string, unknown]> = [
      ["read", { jobId }], ["source", { source: intent }], ["source", { source: { postId } }], ["audio", { source: intent }],
      ["posting", { intent }], ["publication", { intent }], ["find_publication", { postId }],
    ];
    const none = async (why: string) => {
      for (const [action, body] of readOnly) assert.equal(await ask(action, body), undefined, `${action}: ${why}`);
    };
    await lease("first", Date.now() + 60_000);
    try {
      await none("nothing is running in this process, as after a restart");
      const leave = enterDelivery({ jobId, lease: "first", configuration: opening });
      for (const [action, body] of readOnly) assert.equal(await ask(action, body), opening, action);
      for (const action of ["ready", "authorize"]) assert.equal(await ask(action, { intent }), undefined, action);
      assert.equal(await ask("read", { jobId: "publication:another" }), undefined, "another job");
      await lease("first", Date.now() - 1);
      await none("the lease ran out");
      await lease("second", Date.now() + 60_000);
      await none("another delivery holds the lease");
      const leaveSecond = enterDelivery({ jobId, lease: "second", configuration: opening });
      leave();
      assert.equal(await ask("read", { jobId }), opening, "an older delivery's end does not end a newer one");

      // A signed request that opens on the held read still closes on a live one.
      const signer = privateKeyToAccount(`0x${"73".repeat(32)}`);
      const read = async () => f.application.fetch(canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" },
        body: canonical(await signCanonicalRequest(signer, opening, "read", { jobId })),
      });
      const before = rpcMethods.length, answered = await read();
      assert.equal(answered.status, 200, await answered.clone().text());
      assert.ok(rpcMethods.length - before >= reads(directoryRead).length, "the closing read was not live");
      const stranger = await f.application.fetch(canonicalPath, {
        method: "POST", headers: { "content-type": "application/json" },
        body: canonical(await signCanonicalRequest(privateKeyToAccount(`0x${"52".repeat(32)}`), opening, "read", { jobId })),
      });
      assert.equal(stranger.status, 403, "the held read authenticates nobody by itself");
      await f.chain.nextRevision();
      const refused = await read();
      assert.notEqual(refused.status, 200, "nothing leaves once the Directory has changed");
      assert.ok(!(await refused.text()).includes(postId));
      leaveSecond();
      await none("the delivery ended");
    } finally {
      await lease(null, 0);
    }
  });
});

test("a change after a delivery opened stops every effect, and the song still posts once", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture(installed);
  t.after(f.close);
  const { env, deployment } = f.application;
  // Each is made at the last moment before the proof that the effect rests on.
  const planned: Array<[step: string, change: string]> = [
    ["catalog_reserve", "dispatch"],
    ["pin_audio", "add"], // all three files, side by side
    ["pin_manifest", "add"], // refused with them, so sent in its own step
    ["publication", "dispatch"],
    ["publication", "broadcast: configuration"],
    ["publication", "broadcast: stale safe block"],
    ["publication", "broadcast: signature"],
    ["catalog_confirm", "dispatch"],
  ];
  const mutations: string[] = [];
  let armed: string | undefined, changed = false;
  const strike = (change: string) => {
    if (armed !== change) return false;
    armed = undefined;
    return true;
  };
  const revised = <T extends { configurationRevision: number }>(live: T): T =>
    changed ? { ...live, configurationRevision: live.configurationRevision + 1 } : live;
  f.pinner.grantCheck = () => { if (strike("add")) changed = true; };
  f.pinner.view = revised;
  const live = async () => revised(await f.application.liveConfiguration()) as CommunityConfig;
  const dependencies = {
    deployment,
    configuration: live,
    freshConfiguration: live,
    releaseRuntime(config: CommunityConfig) {
      const runtime = firstSongRuntime(env, config, live, deployment), catalog = runtime.catalog!;
      const dispatch = catalog.beforeCatalogDispatch!, transport = catalog.transport!, prove = runtime.posting.beforeBroadcast!;
      catalog.beforeCatalogDispatch = async (operation, fence) => {
        if (strike("dispatch")) changed = true;
        return dispatch(operation, fence);
      };
      catalog.transport = async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname !== "/v1/reservations/status") mutations.push(pathname);
        return transport(request);
      };
      runtime.posting.beforeBroadcast = async (operation) => {
        const verification = runtime.ownerVerification!;
        if (strike("broadcast: configuration")) changed = true;
        if (strike("broadcast: stale safe block")) Object.assign(verification, { maxSafeBlockAgeSeconds: 0n });
        if (strike("broadcast: signature")) Object.assign(verification, {
          client: Object.create(verification.client, { call: { value: async () => ({ data: "0x00" }) } }),
        });
        return prove(operation);
      };
      return runtime;
    },
  } as unknown as CommunityDependencies;

  const refused: string[] = [];
  await f.publish(await f.login(), {
    async deliver(jobId, run) {
      const next = planned[0];
      if (!next || await stepOf(f, jobId) !== next[0]) return run();
      const before = { adds: f.effects.pinAdds, broadcasts: f.effects.broadcasts, mutations: mutations.length };
      armed = next[1];
      await communityQueue({
        messages: [{ body: { jobId }, attempts: 1, ack() {}, retry() {} } as unknown as Message<{ jobId: string }>],
      }, env, dependencies);
      const struck = armed === undefined;
      armed = undefined;
      changed = false;
      // A delivery that only asked for status never reached the effect.
      if (!struck) return;
      const name = next.join(", ");
      assert.equal(f.effects.pinAdds, before.adds, `${name}: something was added`);
      assert.equal(f.effects.broadcasts, before.broadcasts, `${name}: something was broadcast`);
      if (next[1] === "dispatch") assert.equal(mutations.length, before.mutations, `${name}: a request was sent`);
      assert.equal(await stepOf(f, jobId), next[0], `${name}: the song moved on`);
      planned.shift();
      refused.push(name);
    },
  });
  assert.deepEqual(planned, [], "every change was made");
  assert.equal(refused.length, 8);
  assert.deepEqual({ ...f.effects }, { broadcasts: 1, catalogUploads: 1, pinAdds: 3 });
});

test("a posting outside the catalog policy is proved again directly before it is sent", { timeout: 120000 }, async () => {
  // With the runtime's own hook, and with the driver's check when there is none.
  for (const hook of [true, false]) {
    const f = await ownerSongFixture();
    try {
      const { sealed } = await f.addSong("Outside the catalog", "outside-the-catalog-0001");
      const log: string[] = [], { ports } = f, authorization = ports.ownerAuthorization;
      let refuse = hook;
      ports.posting.client = new Proxy(ports.posting.client, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...input: unknown[]) => {
            log.push(String(key));
            return value.apply(target, input);
          };
        },
      });
      if (hook) Object.assign(ports.posting, {
        beforeBroadcast: async () => {
          log.push("proof");
          if (refuse) throw new Error("fixture authority withdrawn");
        },
      });
      else Object.defineProperty(ports, "ownerAuthorization", {
        get() {
          log.push("proof");
          return authorization;
        },
      });
      if (refuse) {
        assert.notEqual((await f.drive(sealed.jobId, 20)).phase, "published");
        assert.ok(log.includes("proof"), "the posting reached its last proof");
        assert.ok(!log.includes("sendRawTransaction"), "nothing is sent on a refused proof");
        refuse = false;
      }
      assert.equal((await f.drive(sealed.jobId)).phase, "published");
      assert.equal(f.posts.broadcasts(), 1);
      assert.equal(log[log.indexOf("sendRawTransaction") - 1], "proof", "nothing remote runs between the proof and the send");
    } finally {
      await f.dispose();
    }
  }
});
