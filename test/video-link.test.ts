// The one video that a shared link names. Ways this can fail: one that is
// hidden, removed, unfinished or private is shown; one that nobody knows costs a
// chain read; a chain that cannot be asked is taken for a missing video; the
// link answers with another video, or with the kept first page.
import assert from "node:assert/strict";
import test from "node:test";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { publishedClips } from "./fixtures/published-clips.ts";

test("a link shows its video only while the feed may", { timeout: 240_000 }, async (t) => {
  const { f, ids } = await publishedClips(3);
  t.after(f.close);
  const { env, db } = f.application;
  env.LIVE_WAIT_UNTIL = () => {};
  const fresh = () => {
    env.PUBLIC_RESULTS = new PublicResultStore({
      now: () => Date.now(),
      unreachable: chainUnreachable,
      places: { playback: 8, clips: 2 },
    });
  };
  const read = async (id: string) => {
    const response = await f.application.fetch(`/api/media/feed?video=${id}`),
      body = (await response.json()) as { items?: { id: string }[]; cursor?: string | null };
    return [response.status, body.items?.map((item) => item.id), body.cursor];
  };
  fresh();
  const listed = await (await f.application.fetch("/api/media/feed")).json() as { items: { id: string }[] };
  for (const id of ids) assert.deepEqual(await read(id), [200, [id], null]);
  const one = await (await f.application.fetch(`/api/media/feed?video=${ids[2]}`)).json() as { items: unknown[] };
  assert.deepEqual(one.items, [listed.items.find((item) => item.id === ids[2])]);

  const asked = f.chain.rpcMethods.length;
  assert.equal((await read("00000000-0000-4000-8000-00000000dead"))[0], 404);
  assert.equal((await read("everyone"))[0], 404);
  assert.equal(f.chain.rpcMethods.length, asked, "Nobody's video costs no chain read");

  const change = (id: string, sql: string) =>
    db.prepare(`UPDATE community_media SET ${sql} WHERE id=?`).bind(id).run();
  await change(ids[0]!, "state='revoked',body=json_set(body,'$.state','revoked')");
  assert.equal((await read(ids[0]!))[0], 410);
  await change(ids[1]!, "purpose='private-review',body=json_set(body,'$.purpose','private-review')");
  assert.equal((await read(ids[1]!))[0], 404);
});
