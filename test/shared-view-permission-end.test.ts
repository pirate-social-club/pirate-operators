// Ending a song for good is an effect like any other. A delivery may plan on a
// configuration that is a few seconds old, but the gate that ends a waiting song
// asks live: it ends nothing while the two differ, and ends it once they agree.
import assert from "node:assert/strict";
import test from "node:test";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { CONFIGURATION_OUTDATED, PERMISSION_ENDED } from "../packages/community/publication-permission.ts";
import { loadJob, type PublicationJob } from "../packages/community/publication-store.ts";
import { communityQueue, type CommunityDependencies } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Job = PublicationJob & { error_code: string | null };
const WINDOW_SECONDS = 60;
class Reached extends Error {}

test("a remembered configuration never ends a waiting song, and a later look does", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const { env, deployment, db } = f.application, owner = await f.login(), seconds = Math.floor(Date.now() / 1000);
  const end = seconds + WINDOW_SECONDS;
  await f.installOwnerWindow({ validFrom: seconds - 900, expiresAt: end });
  const read = async (id: string) => await loadJob(db, id) as Job;
  const message = (jobId: string) => ({
    messages: [{ body: { jobId }, attempts: 1, ack() {}, retry() {} } as unknown as Message<{ jobId: string }>],
  });
  let jobId = "";
  await f.publish(owner, {
    async deliver(id, run) {
      if ((await read(id)).phase === "pin_audio") {
        jobId = id;
        throw new Reached();
      }
      await run();
    },
  }).catch((error: unknown) => { if (!(error instanceof Reached)) throw error; });
  assert.ok(jobId && Date.now() < end * 1000, "SETUP TOO SLOW: the step was reached only after the end. Nothing was tested.");
  await new Promise((done) => setTimeout(done, end * 1000 + 1000 - Date.now()));
  await communityQueue(message(jobId), env);
  const waits = await read(jobId);
  assert.deepEqual([waits.phase, waits.error_code], ["pin_audio", PERMISSION_ENDED]);
  await f.installOwnerWindow({ validFrom: end, expiresAt: end + 3600 });

  let caughtUp = false, planned = 0, live = 0;
  const next = async () => {
    const config = await f.application.liveConfiguration() as CommunityConfig;
    return { ...config, configurationRevision: config.configurationRevision + 1 } as CommunityConfig;
  };
  const current = async () => { live++; return next(); };
  const dependencies = {
    deployment, configuration: current, freshConfiguration: current,
    planningConfiguration: async () => {
      planned++;
      return caughtUp ? next() : await f.application.liveConfiguration() as CommunityConfig;
    },
  } as unknown as CommunityDependencies;
  const before = { ...f.effects };
  await communityQueue(message(jobId), env, dependencies);
  assert.ok(planned > 0 && live > 0, "it planned on the old configuration and asked for the live one");
  assert.deepEqual(await read(jobId), waits, "nothing is ended while the two differ");

  caughtUp = true;
  await communityQueue(message(jobId), env, dependencies);
  const ended = await read(jobId);
  assert.deepEqual([ended.phase, ended.error_code], ["failed", CONFIGURATION_OUTDATED]);
  assert.deepEqual({ ...f.effects }, before, "nothing was sent for it");
});
