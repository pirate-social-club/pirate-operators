// One author's public videos, for their profile. Ways this can fail: another
// author's video is listed; a hidden, removed or failed one is; a released
// dance that names no public author is listed under its owner; the pages skip
// or repeat a video; the kept first page of everyone's videos answers instead;
// the read goes through every video of the community.
import assert from "node:assert/strict";
import test from "node:test";
import { chainUnreachable } from "../services/public-chain-watch.ts";
import { PublicResultStore } from "../services/public-result-store.ts";
import { publishedClips } from "./fixtures/published-clips.ts";

test("an author's videos are paged, theirs alone and only while public", { timeout: 240_000 }, async (t) => {
  const { f, ids, owner } = await publishedClips(4);
  t.after(f.close);
  const { env, db } = f.application,
    other = await f.login("other"),
    authorOf = async (cookie: string) =>
      ((await (await f.application.fetch("/api/session", { headers: { cookie } })).json()) as { authorId: string }).authorId,
    author = await authorOf(owner.cookie),
    stranger = await authorOf(other.cookie);
  env.PUBLIC_RESULTS = new PublicResultStore({
    now: () => Date.now(),
    unreachable: chainUnreachable,
    places: { playback: 8, clips: 2 },
  });
  env.LIVE_WAIT_UNTIL = () => {};
  const read = async (query: string) => {
    const response = await f.application.fetch(`/api/media/feed${query}`);
    return {
      status: response.status,
      ...((await response.json()) as { items?: { id: string; authorId?: string }[]; cursor?: string | null }),
    };
  };
  const listed = async (query: string) => (await read(query)).items?.map((item) => item.id);
  await read(""); // Bring the song index up, and keep everyone's first page.
  assert.deepEqual(await listed(""), ids);
  assert.deepEqual(await listed(`?author=${stranger}`), []);

  const first = await read(`?author=${author}&limit=3`);
  assert.deepEqual(first.items?.map((item) => item.id), ids.slice(0, 3));
  assert.ok(first.items?.every((item) => item.authorId === author));
  const second = await read(`?author=${author}&limit=3&cursor=${encodeURIComponent(first.cursor!)}`);
  assert.deepEqual([second.items?.map((item) => item.id), second.cursor], [ids.slice(3), null]);

  // What the chain has proved a moment ago is not asked for again.
  const asked = f.chain.rpcMethods.length;
  assert.deepEqual(await listed(`?author=${author}&limit=3`), ids.slice(0, 3));
  assert.equal(f.chain.rpcMethods.length, asked);

  // Neither another author's, nor one without a public author, nor one taken down.
  const change = (id: string, sql: string, ...values: string[]) =>
    db.prepare(`UPDATE community_media SET ${sql} WHERE id=?`).bind(...values, id).run();
  await change(ids[0]!, "body=json_remove(body,'$.videoPost.transactionHash')");
  await change(ids[1]!, "state='revoked',body=json_set(body,'$.state','revoked')");
  await change(ids[2]!, "body=json_set(body,'$.videoPost.authorId',?)", stranger);
  assert.deepEqual(await listed(`?author=${author}`), [ids[3]]);

  assert.equal((await read("?author=everyone")).status, 400);

  // Only this account's rows are read, however many videos the others have.
  let rowsRead: number | undefined;
  env.DB = new Proxy(db, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      if (name !== "prepare") return value.bind(target);
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("$.videoPost.authorId")) return statement;
        return {
          bind: (...values: unknown[]) => ({
            all: async () => {
              const result = await statement.bind(...values).all();
              rowsRead = result.meta.rows_read;
              return result;
            },
          }),
        };
      };
    },
  });
  try {
    assert.deepEqual(await listed(`?author=${stranger}`), []);
  } finally {
    env.DB = db;
  }
  assert.ok(rowsRead !== undefined && rowsRead < ids.length, `read ${rowsRead} rows for an author without videos`);
});
