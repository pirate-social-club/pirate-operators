import test from "node:test";
import type { PostManifest } from "../packages/community/post-manifest.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { postNewer } from "./fixtures/newer-songs.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
const count = Number(process.env.SONGS);
test(`measure ${process.env.LABEL} ${count}`, { timeout: 900_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const owner = await f.login(), { db, env, fetch: call } = f.application;
  await f.publish(owner);
  const { post_id } = (await db.prepare("SELECT post_id FROM media_submissions LIMIT 1").first<{ post_id: string }>())!;
  const { post } = await (await call(`/api/public/posts/${post_id}/proof`)).json() as { post: PostManifest };
  // A block for each song would put the chain's clock far ahead of ours.
  await f.chain.rpc("evm_setIntervalMining", [1]);
  await postNewer(f, post, count - 1, db);
  await f.chain.rpc("evm_setIntervalMining", [0]);
  await f.chain.rpc("evm_setAutomine", [true]);
  const read = async (path: string) => {
    const calls = f.chain.rpcMethods.length, start = performance.now(), response = await call(path), body = await response.json() as any;
    return { status: response.status, ms: performance.now() - start, calls: f.chain.rpcMethods.length - calls, body };
  };
  let feed = await read("/api/feed");
  console.log(`MEASURE ${process.env.LABEL} songs=${count} first answer ${feed.status} ${feed.body.error ?? ""}`);
  const cold = feed.ms;
  for (let n = 0; n < 600 && (feed.status !== 200 || feed.body.posts[0].manifest.title !== `Newer song ${count - 2}`); n++) feed = await read("/api/feed");
  if (feed.status !== 200) throw Error(JSON.stringify(feed.body));
  const show = async (name: string, path: string, times: number) => {
    const all = [];
    for (let n = 0; n < times; n++) all.push(await read(path));
    const ms = all.map((one) => one.ms).sort((a, b) => a - b);
    console.log(`MEASURE ${process.env.LABEL} songs=${count} ${name} status=${all[0]!.status} listed=${all[0]!.body.posts?.length} median=${ms[times >> 1]!.toFixed(1)}ms max=${ms.at(-1)!.toFixed(1)}ms rpc=${all.at(-1)!.calls}`);
  };
  console.log(`MEASURE ${process.env.LABEL} songs=${count} first-ever=${cold.toFixed(0)}ms listed=${feed.body.posts.length} older=${feed.body.older}`);
  await show("feed-not-kept", "/api/feed", 15);
  const last = feed.body.older;
  if (process.env.LABEL !== "before" && last) await show("older-page", `/api/public/songs?after=${last}`, 15);
  const refreshes: Promise<unknown>[] = [];
  env.PUBLIC_RESULTS = createPublicResults(() => Date.now());
  env.LIVE_WAIT_UNTIL = (work: Promise<unknown>) => { refreshes.push(work); };
  await read("/api/feed"); await Promise.all(refreshes);
  await show("feed-kept", "/api/feed", 40);
  await show("community-kept", "/api/public/community", 40);
  await Promise.allSettled(refreshes);
});
