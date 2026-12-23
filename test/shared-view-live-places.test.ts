// A delivery may plan on a view that is a few seconds old. No effect may. Here
// the shared view keeps saying yes, and its clock stands still, while only the
// live answer changes directly before an effect. Real site, pinner, managed
// service and recognition handlers in front of Anvil.
import assert from "node:assert/strict";
import test from "node:test";
import { hashJson } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { safeViews } from "../packages/community/safe-view.ts";
import { communityQueue, type CommunityDependencies } from "../services/community-application.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
async function stepOf(f: Fixture, jobId: string): Promise<string> {
  const job = await loadJob(f.application.db, jobId);
  return job.phase === "uncertain" ? String(JSON.parse(job.progress_json).resumePhase) : job.phase;
}

test("a shared view that still says yes lets no effect through once the live answer is no", { timeout: 240000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  const { env, deployment, db } = f.application;
  const planned: Array<[step: string, place: string, change: "configuration" | "expiry"]> = [
    ["catalog_reserve", "dispatch", "configuration"],
    ["catalog_reserve", "dispatch", "expiry"],
    ["pin_audio", "add", "configuration"],
    ["pin_manifest", "add", "configuration"],
    ["publication", "fee", "configuration"],
    ["publication", "fee", "expiry"],
    ["publication", "broadcast", "configuration"],
    ["publication", "broadcast", "expiry"],
    ["catalog_confirm", "dispatch", "configuration"],
  ];
  const mutations: string[] = [];
  let armed: string | undefined, changed = false, expired = false, plannedReads = 0;
  const strike = (place: string) => {
    if (armed !== place) return;
    armed = undefined;
    if (planned[0]![2] === "expiry") expired = true;
    else changed = true;
  };
  const revised = <T extends { configurationRevision: number }>(live: T): T =>
    changed ? { ...live, configurationRevision: live.configurationRevision + 1 } : live;
  f.pinner.grantCheck = () => strike("add");
  f.pinner.view = revised;
  const live = async () => revised(await f.application.liveConfiguration()) as CommunityConfig;
  const planningConfiguration = async () => {
    plannedReads++;
    return await f.application.liveConfiguration() as CommunityConfig;
  };
  const scope = { communityId: deployment.directoryProfile.communityId, configuration: hashJson(deployment.directoryProfile), endpoint: deployment.rpcUrl };
  const dependencies = {
    deployment, configuration: live, freshConfiguration: live, planningConfiguration,
    releaseRuntime(config: CommunityConfig) {
      const runtime = firstSongRuntime(env, config, live, deployment, { views: safeViews(() => 0), scope, currentConfiguration: planningConfiguration });
      const catalog = runtime.catalog!, verification = runtime.ownerVerification!, clock = verification.now;
      assert.ok(verification.planning, "the runtime plans on the shared view");
      // Only the live proof's clock moves; the one that plans keeps its own.
      Object.assign(verification, { now: () => clock() + (expired ? 10 * 365 * 86400 : 0) });
      const dispatch = catalog.beforeCatalogDispatch!, transport = catalog.transport!,
        prove = runtime.posting.beforeBroadcast!, reserve = runtime.posting.ownerReservationCondition!;
      catalog.beforeCatalogDispatch = async (operation, fence) => { strike("dispatch"); return dispatch(operation, fence); };
      catalog.transport = async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname !== "/v1/reservations/status") mutations.push(pathname);
        return transport(request);
      };
      runtime.posting.ownerReservationCondition = async (...input) => { strike("fee"); return reserve(...input); };
      runtime.posting.beforeBroadcast = async (operation) => { strike("broadcast"); return prove(operation); };
      return runtime;
    },
  } as unknown as CommunityDependencies;
  const charges = async () => (await db.prepare("SELECT COUNT(*) AS n FROM spending_reservations").first<{ n: number }>())!.n;

  const refused: string[] = [];
  await f.publish(await f.login(), {
    async deliver(jobId, run) {
      const next = planned[0];
      if (!next || await stepOf(f, jobId) !== next[0]) return run();
      const name = next.join(", "), before = { ...f.effects, mutations: mutations.length, charges: await charges() }, reads = plannedReads;
      armed = next[1];
      await communityQueue({
        messages: [{ body: { jobId }, attempts: 1, ack() {}, retry() {} } as unknown as Message<{ jobId: string }>],
      }, env, dependencies);
      const struck = armed === undefined;
      armed = undefined;
      changed = expired = false;
      if (!struck) return;
      assert.ok(plannedReads > reads, `${name}: the delivery did not plan on the shared view`);
      assert.equal(f.effects.pinAdds, before.pinAdds, `${name}: something was added`);
      assert.equal(f.effects.broadcasts, before.broadcasts, `${name}: something was broadcast`);
      if (next[1] === "dispatch") assert.equal(mutations.length, before.mutations, `${name}: a request was sent`);
      if (next[1] === "fee") assert.equal(await charges(), before.charges, `${name}: a fee was reserved`);
      assert.equal(await stepOf(f, jobId), next[0], `${name}: the song moved on`);
      planned.shift();
      refused.push(name);
    },
  });
  assert.deepEqual(planned, [], "every change was made");
  assert.equal(refused.length, 9);
  assert.deepEqual({ ...f.effects }, { broadcasts: 1, catalogUploads: 1, pinAdds: 3 });
});
