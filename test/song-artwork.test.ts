// A song's cover through the actual application: real sign-in, D1, R2 and
// owner publication. Ways a cover can go wrong for someone:
// 1. The owner adds one and listeners never see it, or see another picture.
// 2. It is visible before its song is published.
// 3. Someone else changes it, or it changes once its song has been sent.
// 4. A file that is not a picture is served from the community's address.
// 5. Songs without one stop working.
// 6. It stays up after its song is taken down.
// 7. Adding or removing one is accepted and then lost.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ARTWORK_BYTES } from "../packages/community/artwork-image.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

const picture = (signature: number[], size = 4096) => {
  const bytes = new Uint8Array(size).fill(7);
  bytes.set(signature);
  return bytes;
};
const jpeg = picture([0xff, 0xd8, 0xff, 0xe0]);
const png = picture([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const webp = picture([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

/** Runs `first` before each database transaction that changes a draft cover or
 * seals a song. */
function beforeTransactions(
  env: { DB: D1Database },
  first: (kind: "changing" | "sealing") => Promise<void>,
) {
  let prepared = "";
  env.DB = new Proxy(env.DB, {
    get: (target, name) => {
      if (name === "prepare")
        return (sql: string) => {
          prepared += sql;
          return target.prepare(sql);
        };
      if (name === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const sql = prepared;
          prepared = "";
          if (sql.includes("SET upload_state='sealed'")) await first("sealing");
          else if (sql.includes("draftArtwork")) await first("changing");
          return target.batch(statements);
        };
      const value = Reflect.get(target, name);
      return value.bind?.(target) ?? value;
    },
  });
}

test("an owner's cover is published with its song and only its song", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true });
  t.after(f.close);
  const owner = await f.login();
  const { fetch } = f.application;
  const status = async (response: Promise<Response>) => (await response).status;
  let artworkPath = "", uploadPath = "";

  const song = await f.publish(owner, {
    beforeSeal: async (submissionId, postId) => {
      uploadPath = `/api/uploads/${submissionId}/artwork`;
      artworkPath = `/api/public/posts/${postId}/artwork`;
      const put = (body: Uint8Array<ArrayBuffer> | string, type = "image/jpeg") =>
        owner.write(uploadPath, "PUT", body, { "content-type": type });

      // Only the owner, from the community's own page.
      const other = await f.login("other");
      assert.equal(await status(other.write(uploadPath, "PUT", jpeg)), 404);
      assert.equal(await status(owner.write(uploadPath, "PUT", jpeg, { "x-csrf-token": "wrong" })), 403);
      assert.equal(await status(owner.write(uploadPath, "PUT", jpeg, { origin: "https://attacker.example" })), 403);
      assert.equal(await status(fetch(uploadPath, { method: "PUT", body: jpeg })), 403);
      assert.equal(await status(owner.write(uploadPath, "POST", jpeg)), 405);

      // Only a picture, whatever it is called.
      for (const body of ["<svg xmlns='http://www.w3.org/2000/svg'/>", "<!doctype html><script>1</script>", "GIF89a", "\xff\xd8\xff", "x"])
        assert.equal(await status(put(body, "image/png")), 415, body);
      assert.equal(await status(put(new Uint8Array(MAX_ARTWORK_BYTES + 1).fill(0xff))), 413);
      assert.equal(await status(put(picture([0xff, 0xd8, 0xff], MAX_ARTWORK_BYTES))), 200);

      // It can be changed, taken away and added again until the song is sent.
      assert.equal(await status(put(png, "text/html")), 200);
      assert.equal(await status(owner.write(uploadPath, "DELETE", "")), 200);
      assert.equal(await status(owner.write(uploadPath, "DELETE", "")), 200);
      assert.equal(await status(put(webp)), 200);
      assert.equal(await status(put(webp)), 200);
      // Only the one chosen is kept.
      const kept = await f.application.env.MEDIA.list({ prefix: "song-artwork/" });
      assert.equal(kept.objects.length, 1);

      // Nobody else sees it yet.
      const early = await fetch(artworkPath);
      assert.equal(early.status, 404);
      assert.equal(((await early.json()) as { error: string }).error, "public_song_not_found");
    },
  });
  assert.equal(song.job.phase, "published");

  const { post } = await f.assertPublicSong(song);
  assert.equal(post.artworkUrl, artworkPath);
  const shown = await fetch(artworkPath);
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get("content-type"), "image/webp");
  assert.equal(shown.headers.get("x-content-type-options"), "nosniff");
  // Nothing may keep showing it after the community stops.
  assert.equal(shown.headers.get("cache-control"), "no-store");
  // The .eth page shows it from another origin, without cookies.
  assert.equal(shown.headers.get("access-control-allow-origin"), "*");
  assert.equal(shown.headers.get("access-control-allow-credentials"), null);
  assert.deepEqual(new Uint8Array(await shown.arrayBuffer()), webp);
  const head = await fetch(artworkPath, { method: "HEAD" });
  assert.equal(head.headers.get("content-length"), String(webp.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(await status(fetch(artworkPath + "?size=1")), 405);
  // Another post's address. Always a different one, also when this one starts with 00.
  const otherPath = artworkPath.replace(/0x(..)/, (_, byte) => (byte === "00" ? "0x01" : "0x00"));
  assert.equal(await status(fetch(otherPath)), 404);

  // Published, so it stays as it is.
  for (const method of ["PUT", "DELETE"])
    assert.equal(await status(owner.write(uploadPath, method, jpeg)), 409);
  assert.deepEqual(new Uint8Array(await (await fetch(artworkPath)).arrayBuffer()), webp);

  // Losing the picture costs the picture, not the song.
  const { env, db } = f.application;
  for (const { key } of (await env.MEDIA.list({ prefix: "song-artwork/" })).objects)
    await env.MEDIA.delete(key);
  assert.equal(await status(fetch(artworkPath)), 404);
  await f.assertPublicSong(song);
  env.DB = new Proxy(db, {
    get: (target, name) => {
      const value = Reflect.get(target, name);
      if (name !== "prepare") return value.bind?.(target) ?? value;
      return (sql: string) => {
        if (sql.includes("'$.artwork'")) throw new Error("fixture outage");
        return target.prepare(sql);
      };
    },
  });
  assert.equal((await f.assertPublicSong(song)).post.artworkUrl, undefined);
});

test("a song has the cover last accepted for it, for as long as the song is up", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true });
  t.after(f.close);
  const owner = await f.login();
  const { env, fetch } = f.application;
  const held: Array<() => void> = [];
  let holding = false, whileSealing: (() => Promise<void>) | undefined;
  beforeTransactions(env, async (kind) => {
    if (kind === "sealing") {
      const change = whileSealing;
      whileSealing = undefined;
      await change?.();
    } else if (holding) {
      const gate = Promise.withResolvers<void>();
      held.push(gate.resolve);
      await gate.promise;
    }
  });

  let artworkPath = "", sealPath = "";
  const late: Array<Promise<Response>> = [];
  const song = await f.publish(owner, {
    beforeSeal: async (submissionId, postId) => {
      const path = `/api/uploads/${submissionId}/artwork`;
      artworkPath = `/api/public/posts/${postId}/artwork`;
      sealPath = `/api/uploads/${submissionId}/seal`;
      assert.equal((await owner.write(path, "PUT", webp)).status, 200);
      // These are let in before the song is sealed and take effect after.
      holding = true;
      for (const [method, body] of [["PUT", jpeg], ["DELETE", ""]] as const) {
        late.push(owner.write(path, method, body));
        while (held.length < late.length) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      holding = false;
      // Sealing has read the submission, cover and all, when this is accepted.
      whileSealing = async () => {
        assert.equal((await owner.write(path, "PUT", png)).status, 200);
      };
    },
  });
  assert.equal(whileSealing, undefined);
  const shown = async () => {
    const response = await fetch(artworkPath);
    return response.status === 200 ? new Uint8Array(await response.arrayBuffer()) : response.status;
  };
  assert.deepEqual(await shown(), png);
  for (const [index, request] of late.entries()) {
    held[index]!();
    const refused = await request;
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: string }).error, "artwork_already_final");
    assert.deepEqual(await shown(), png);
  }
  assert.equal((await env.MEDIA.list({ prefix: "song-artwork/" })).objects.length, 1);
  // The same song sent again is still the same song.
  const again = await owner.write(sealPath, "POST", "{}", { "content-type": "application/json" });
  assert.equal(again.status, 202, await again.clone().text());
  assert.equal(((await again.json()) as { jobId: string }).jobId, song.jobId);
  assert.deepEqual(await shown(), png);

  // Its publisher's songs are withdrawn: the cover goes with the song.
  const { post, receipt } = await f.assertPublicSong(song);
  await f.chain.publishRevision((c) => ({
    ...c,
    configurationRevision: c.configurationRevision + 1,
    publisher: web2Other.address.toLowerCase() as typeof c.publisher,
    publisherRevocations: [
      { postsContract: c.postsContract, publisher: c.publisher, fromBlock: String(receipt.blockNumber) },
    ],
  }));
  assert.equal((await fetch(post.audioUrl)).status, 404);
  assert.equal(await shown(), 404);
});

test("a song that is no longer public has no public cover", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true });
  t.after(f.close);
  const owner = await f.login();
  let artworkPath = "";
  await f.publish(owner, {
    beforeSeal: async (submissionId, postId) => {
      artworkPath = `/api/public/posts/${postId}/artwork`;
      assert.equal((await owner.write(`/api/uploads/${submissionId}/artwork`, "PUT", jpeg)).status, 200);
    },
  });
  assert.equal((await f.application.fetch(artworkPath)).status, 200);
  // The community's own job still says published.
  await f.application.db.prepare("DELETE FROM public_post_revisions").run();
  assert.equal((await f.application.fetch(artworkPath)).status, 404);
});

test("a song without a cover is published as before", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true });
  t.after(f.close);
  const owner = await f.login();
  let artworkPath = "", whileSealing: (() => Promise<void>) | undefined;
  beforeTransactions(f.application.env, async (kind) => {
    if (kind !== "sealing") return;
    const change = whileSealing;
    whileSealing = undefined;
    await change?.();
  });
  const song = await f.publish(owner, {
    beforeSeal: async (submissionId, postId) => {
      artworkPath = `/api/public/posts/${postId}/artwork`;
      const path = `/api/uploads/${submissionId}/artwork`;
      assert.equal((await owner.write(path, "PUT", jpeg)).status, 200);
      // Taken away just after sealing read the submission.
      whileSealing = async () => {
        assert.equal((await owner.write(path, "DELETE", "")).status, 200);
      };
    },
  });
  assert.equal(whileSealing, undefined);
  const { post } = await f.assertPublicSong(song);
  assert.equal("artworkUrl" in post, false);
  assert.equal((await f.application.fetch(artworkPath)).status, 404);
});

test("owned choices protect artist, artwork and seal against another device", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true });
  t.after(f.close);
  const owner = await f.login(), other = await f.login("other");
  const { env, fetch } = f.application;
  let race: (() => Promise<void>) | undefined;
  beforeTransactions(env, async kind => {
    if (kind !== "sealing") return;
    const change = race;
    race = undefined;
    await change?.();
  });
  const song = await f.publish(owner, {
    beforeSeal: async id => {
      const path = "/api/uploads/" + id;
      const read = async () => {
        const reply = await fetch(path, { headers: { cookie: owner.cookie } });
        assert.equal(reply.status, 200);
        return (await reply.json() as { choices: { revision: string; artwork: string | null; artist: string | null } }).choices;
      };
      assert.equal((await fetch(path, { headers: { cookie: other.cookie } })).status, 404);
      const start = await read();
      assert.equal(start.artist, null);
      assert.equal(start.artwork, null);
      const headers = (revision: string) => ({ "x-pirate-song-revision": revision, "content-type": "application/json" });
      const artist = (revision: string, artist: string) =>
        owner.write(path + "/artist", "PUT", JSON.stringify({ artist }), headers(revision));
      assert.equal((await artist(start.revision, " Fixture band ")).status, 200);
      const named = await read();
      assert.equal(named.artist, "Fixture band");
      assert.notEqual(named.revision, start.revision);
      assert.equal((await owner.write(path + "/artwork", "PUT", jpeg, headers(named.revision))).status, 200);
      const chosen = await read();
      assert.match(chosen.artwork!, /^0x[0-9a-f]{64}$/);
      assert.equal((await artist(named.revision, "Stale band")).status, 409);
      assert.equal((await owner.write(path + "/artwork", "PUT", png, headers(named.revision))).status, 409);
      assert.equal((await owner.write(path + "/artwork", "DELETE", "", headers(named.revision))).status, 409);
      assert.deepEqual(await read(), chosen);
      race = async () => {
        assert.equal((await artist(chosen.revision, "Newer band")).status, 200);
      };
      const seal = await owner.write(path + "/seal", "POST", "{}", headers(chosen.revision));
      assert.equal(seal.status, 409);
      assert.equal(race, undefined);
      assert.equal((await read()).artist, "Newer band");
      assert.equal(await env.DB.prepare("SELECT job_id FROM publication_jobs WHERE submission_id=?").bind(id).first(), null);
      assert.equal((await env.MEDIA.list({ prefix: "song-artwork/" })).objects.length, 1);
    },
  });
  assert.equal(song.job.phase, "published");
});
