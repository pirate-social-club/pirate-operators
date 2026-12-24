// The reads of a song list in the installed runtime, which ends a request's
// work once it is answered. Failures guarded here: a lyrics file that comes too
// late for the answer is cut off and asked for again for ever, a scheduler tick
// that waits for it, more than 16 files under way over all checks, and a
// gateway asked again after it refused. Only the gateways are simulated.
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import type { Hex } from "viem";
import { canonical, hashJson } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";

const compiled = await build({
  stdin: {
    contents: `import {readableLyrics} from './services/community-public.ts';
      import {publicIpfsCache} from './services/public-ipfs-cache.ts';
      import {PublicResultStore, attended} from './services/public-result-store.ts';
      import {warmPublicResults} from './services/public-result-warmup.ts';
      let store = new PublicResultStore({now: Date.now, unreachable: () => false});
      const answer = async (env, waitUntil, renew) => {
        const posts = await (await env.MEDIA.get('posts')).json(),
          prove = async () => (await readableLyrics(posts, {
            contentCache: publicIpfsCache(env.MEDIA), background: attended(waitUntil),
          })).map((lyrics) => lyrics?.sourceText ?? null);
        return Response.json(await (renew ? store.renew('songs:c', prove) : store.read('songs:c', prove, waitUntil)));
      };
      export default {
        fetch(request, env, ctx) {
          // Everything kept has run out, as it does after 90 seconds.
          store = new PublicResultStore({now: Date.now, unreachable: () => false});
          return answer(env, (work) => ctx.waitUntil(work), false);
        },
        async scheduled(event, env) {
          await warmPublicResults((path, waitUntil) => answer(env, waitUntil, true), ['/api/feed']);
        },
      };`,
    resolveDir: process.cwd(),
    sourcefile: "late-lyrics-worker.ts",
  },
  bundle: true, write: false, platform: "browser", format: "esm", target: "es2024",
  external: ["node:*"], logLevel: "silent",
});

async function site(count: number, gateway: (request: Request) => Promise<number>) {
  const files = new Map<string, Uint8Array<ArrayBuffer>>(),
    texts = Array.from({ length: count }, (_, index) => `one\ntwo ${index}`),
    posts = await Promise.all(texts.map(async (text, index) => {
      const id = {
          chainId: 6343, postsContract: `0x${"2".repeat(40)}` as Hex,
          communityId: hashJson("late lyrics") as Hex, postId: hashJson(["late", index]) as Hex,
        },
        bytes = new TextEncoder().encode(canonical(createLyrics(id, text))),
        pin = await preparePin(bytes, "application/json");
      files.set(pin.uri.slice(7), bytes);
      return { ...id, media: [{ role: "lyrics", ...pin }] };
    })),
    seen = { requests: [] as string[], open: new Map<string, number>(), most: 0 },
    mf = new Miniflare({
      modules: true, script: compiled.outputFiles[0]!.text,
      compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"], r2Buckets: ["MEDIA"],
      outboundService: async (request: Request) => {
        const cid = new URL(request.url).pathname.slice("/ipfs/".length);
        seen.requests.push(request.url);
        seen.open.set(cid, (seen.open.get(cid) ?? 0) + 1);
        seen.most = Math.max(seen.most, seen.open.size);
        // A look given up by the site ends here too, so only live ones count.
        const left = () => {
          const rest = seen.open.get(cid)! - 1;
          if (rest) seen.open.set(cid, rest);
          else seen.open.delete(cid);
        };
        const status = await gateway(request).finally(left);
        return status === 200 ? new Response(files.get(cid)) : new Response("refused", { status });
      },
    } as unknown as ConstructorParameters<typeof Miniflare>[0]);
  await (await mf.getR2Bucket("MEDIA")).put("posts", JSON.stringify(posts));
  return {
    mf, seen, texts,
    copies: async () => (await (await mf.getR2Bucket("MEDIA")).list({ prefix: "public-ipfs/" })).objects.length,
    list: async () => {
      const started = Date.now(),
        response = await mf.dispatchFetch("https://site.example/");
      assert.equal(response.status, 200);
      return { texts: (await response.json()) as (string | null)[], ms: Date.now() - started };
    },
  };
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (holds: () => Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(200)) if (await holds()) return true;
  return false;
};

test("a file that needs 3.5 s is missing once and there at the second check", { timeout: 60_000, concurrency: true }, async (t) => {
  const s = await site(3, async () => { await pause(3_500); return 200; });
  t.after(() => s.mf.dispose());
  const first = await s.list();
  assert.deepEqual(first.texts, [null, null, null]);
  assert.ok(first.ms < 6_500, `the list waited ${first.ms} ms`);
  assert.ok(await until(async () => (await s.copies()) === 3, 8_000), "the late files were cut off");
  const asked = s.seen.requests.length,
    second = await s.list();
  assert.deepEqual(second.texts, s.texts);
  assert.ok(second.ms < 2_000);
  assert.equal(s.seen.requests.length, asked);
});

test("a scheduler tick does not wait for late files, and a visitor's check gets them", { timeout: 60_000 }, async (t) => {
  const s = await site(3, async () => { await pause(3_500); return 200; });
  t.after(() => s.mf.dispose());
  const started = Date.now(),
    worker = await s.mf.getWorker();
  await worker.scheduled();
  const took = Date.now() - started;
  assert.ok(took < 6_500, `the tick took ${took} ms`);
  await s.list();
  assert.ok(await until(async () => (await s.copies()) === 3, 15_000));
  assert.deepEqual((await s.list()).texts, s.texts);
});

test("two checks at once keep to 16 files, and the rest goes on behind the answer", { timeout: 90_000 }, async (t) => {
  const s = await site(40, async () => { await pause(1_900); return 200; });
  t.after(() => s.mf.dispose());
  const [first] = await Promise.all([s.list(), pause(1_000).then(() => s.list())]);
  assert.ok(first.ms < 6_500, `the list waited ${first.ms} ms`);
  assert.ok(first.texts.some((text) => text !== null) && first.texts.includes(null));
  assert.ok(await until(async () => (await s.copies()) === 40, 20_000), `${await s.copies()} of 40 arrived`);
  assert.ok(s.seen.most <= 16, `${s.seen.most} files at once`);
  assert.deepEqual((await s.list()).texts, s.texts);
});

test("a gateway that refuses is not asked again in the same check", { timeout: 60_000 }, async (t) => {
  let refuse = true;
  const s = await site(100, async () => (refuse ? 429 : 200));
  t.after(() => s.mf.dispose());
  assert.deepEqual(new Set((await s.list()).texts), new Set([null]));
  await pause(500);
  assert.equal(new Set(s.seen.requests).size, s.seen.requests.length, "one file twice at one gateway");
  assert.ok(s.seen.requests.length <= 32, `${s.seen.requests.length} requests`);
  refuse = false;
  assert.deepEqual((await s.list()).texts, s.texts);
});
