// The public site while the chain confirms slowly, over the real installed
// routes and a local chain whose safe block stays behind. Guarded here: public
// pages that close with an old safe block, one that stays open past a refusal
// or on a chain that has stopped, and a sign-in, an upload, a signature or
// private media that goes on without a young safe block.
import assert from "node:assert/strict";
import test from "node:test";
import { openPublicPage } from "../services/community-application.ts";
import { saveCheckedState } from "../services/public-checked-state.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { publishedClips } from "./fixtures/published-clips.ts";
import { web2Owner } from "./fixtures/web2-first-song-chain.ts";

test("public pages stay open while the chain is only slow, and nothing else does", { timeout: 300_000 }, async (t) => {
  const { f, ids, owner, renewPolicy } = await publishedClips(2),
    realNow = Date.now;
  let late = 0;
  t.after(async () => {
    Date.now = realNow;
    await f.close();
  });
  Date.now = () => realNow() + late;
  const { env, db, deployment } = f.application,
    { communityId } = f.application.configuration(),
    limit = Number(deployment.freshness.maxSafeBlockAgeSeconds);
  assert.ok(limit < 700);
  // One clip its author keeps private: its playback is no public reading.
  const [hidden, shown] = ids as [string, string];
  await db
    .prepare("UPDATE community_media SET purpose='private-review',body=json_set(body,'$.purpose','private-review') WHERE id=?")
    .bind(hidden)
    .run();
  const { post_id: song } = (await db.prepare("SELECT post_id FROM media_submissions LIMIT 1").first<{ post_id: string }>())!,
    pages = [
      "/api/feed",
      "/api/public/community",
      "/.well-known/pirate-client.json",
      "/api/capabilities/opening",
      `/api/public/posts/${song}/audio`,
      `/api/public/posts/${song}/proof`,
      "/api/media/feed",
      `/api/media/${shown}/playback`,
    ];
  let refreshes: Promise<unknown>[] = [];
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const restart = () => { env.PUBLIC_RESULTS = createPublicResults(() => Date.now()); },
    settled = async () => {
      await Promise.allSettled(refreshes);
      refreshes = [];
    },
    read = async () => {
      const answers: Record<string, string> = {};
      for (const page of pages) {
        const response = await f.application.fetch(page);
        answers[page] = `${response.status} ${Buffer.from(await response.arrayBuffer()).toString("base64")}`;
      }
      await settled();
      return answers;
    },
    statuses = async () => Object.values(await read()).map((answer) => Number(answer.slice(0, 3))),
    /** Time passes, and only the newest block follows. */
    pass = async (seconds: number) => {
      late += seconds * 1_000;
      await f.chain.rpc("evm_setNextBlockTimestamp", [Math.floor(Date.now() / 1_000)]);
      await f.chain.rpc("anvil_mine", ["0x2", "0x0"]);
    },
    post = (path: string, body: unknown) =>
      f.application.fetch(path, {
        method: "POST",
        headers: { origin: deployment.origin, "content-type": "application/json", cookie: owner.cookie },
        body: JSON.stringify(body),
      }),
    /** What needs a young safe block, and the error each one answers with. */
    strict = async () => {
      const answers = {
        "sign-in": await post("/api/auth/challenge", { address: web2Owner.address }),
        capabilities: await f.application.fetch("/api/capabilities"),
        "community record": await f.application.fetch("/.well-known/pirate-community.json"),
        "private clip": await f.application.fetch(`/api/media/${hidden}/playback`, { headers: { cookie: owner.cookie } }),
      };
      const errors: Record<string, string | undefined> = {};
      for (const [name, response] of Object.entries(answers))
        errors[name] = ((await response.json().catch(() => ({}))) as { error?: string }).error;
      return errors;
    },
    refused = (errors: Record<string, string | undefined>) => {
      for (const [name, error] of Object.entries(errors))
        assert.equal(error, "community_authority_unavailable", name);
    };

  restart();
  const plain = await read();
  for (const [page, answer] of Object.entries(plain)) assert.ok(answer.startsWith("200 "), page);
  for (const [name, error] of Object.entries(await strict()))
    assert.notEqual(error, "community_authority_unavailable", name);
  assert.equal(
    await saveCheckedState({ store: env.PUBLIC_RESULTS!, db, bucket: env.MEDIA, communityId }),
    "saved",
  );
  await f.chain.holdSafe();

  for (const [name, seconds] of [["700 s", 700], ["several hours", 5 * 3_600]] as const)
    await t.test(`a safe block of ${name} closes no public page and opens nothing else`, async () => {
      await pass(seconds);
      assert.deepEqual(await read(), plain, "what was kept has long run out");
      await pass(20);
      assert.deepEqual(await read(), plain, "kept, and checked again behind it");
      assert.deepEqual(await read(), plain, "that check did not end it");
      restart();
      assert.deepEqual(await read(), plain, "a new process, with nothing kept");
      restart();
      assert.equal(await openPublicPage(env), "opened");
      refused(await strict());
    });

  await t.test("a chain that has stopped is not a slow one", async () => {
    restart();
    late += (limit + 60) * 1_000;
    assert.ok((await statuses()).every((status) => status === 503));
    await pass(0);
    assert.deepEqual(await read(), plain);
  });

  await t.test("a configuration changed meanwhile ends it, until the chain confirms the new one", async () => {
    await f.chain.nextRevision();
    await pass(20);
    await read(); // What was kept, and the check behind it that refuses it.
    assert.ok((await statuses()).every((status) => status === 503));
    restart();
    assert.ok((await statuses()).every((status) => status === 503), "nor does a new process open it");
    f.chain.lagCalls(true);
    restart();
    assert.ok((await statuses()).every((status) => status >= 500), "nor a node that does not have it yet");
    f.chain.lagCalls(false);
    refused(await strict());
    f.chain.releaseSafe();
    await f.chain.rpc("anvil_mine", ["0x80", "0x0"]);
    renewPolicy();
    assert.ok((await statuses()).every((status) => status === 200));
  });
});
