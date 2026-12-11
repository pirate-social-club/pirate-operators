// A song's cover through the actual application: real sign-in, D1, R2 and
// owner publication. Ways a cover can go wrong for someone:
// 1. The owner adds one and listeners never see it, or see another picture.
// 2. It is visible before its song is published.
// 3. Someone else changes it, or it changes after the song is published.
// 4. A file that is not a picture is served from the community's address.
// 5. Songs without one stop working.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ARTWORK_BYTES } from "../packages/community/artwork-image.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

const picture = (signature: number[], size = 4096) => {
  const bytes = new Uint8Array(size).fill(7);
  bytes.set(signature);
  return bytes;
};
const jpeg = picture([0xff, 0xd8, 0xff, 0xe0]);
const png = picture([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const webp = picture([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

test("an owner's cover is published with its song and only its song", { timeout: 180_000 }, async (t) => {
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

      // Nobody else sees it yet.
      const early = await fetch(artworkPath);
      assert.equal(early.status, 404);
      assert.equal(((await early.json()) as { error: string }).error, "artwork_not_found");
    },
  });
  assert.equal(song.job.phase, "published");

  const { post } = await f.assertPublicSong(song);
  assert.equal(post.artworkUrl, artworkPath);
  const shown = await fetch(artworkPath);
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get("content-type"), "image/webp");
  assert.equal(shown.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await shown.arrayBuffer()), webp);
  const head = await fetch(artworkPath, { method: "HEAD" });
  assert.equal(head.headers.get("content-length"), String(webp.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(await status(fetch(artworkPath + "?size=1")), 405);
  assert.equal(await status(fetch(artworkPath.replace(/0x../, "0x00"))), 404);

  // Published, so it stays as it is.
  for (const method of ["PUT", "DELETE"])
    assert.equal(await status(owner.write(uploadPath, method, jpeg)), 409);
  assert.deepEqual(new Uint8Array(await (await fetch(artworkPath)).arrayBuffer()), webp);

  // Losing the picture costs the picture, not the song.
  await f.application.env.MEDIA.delete(
    `song-artwork/${f.application.configuration().communityId}/${post.manifest.postId}`,
  );
  assert.equal(await status(fetch(artworkPath)), 404);
  assert.equal((await f.assertPublicSong(song)).post.artworkUrl, undefined);
  const media = f.application.env.MEDIA;
  f.application.env.MEDIA = new Proxy(media, {
    get: (target, name) => {
      const value = Reflect.get(target, name);
      if (name !== "list") return value.bind?.(target) ?? value;
      return async (options: R2ListOptions) => {
        if (options.prefix?.startsWith("song-artwork/")) throw new Error("fixture outage");
        return target.list(options);
      };
    },
  });
  assert.equal((await f.assertPublicSong(song)).post.artworkUrl, undefined);
});

test("a song without a cover is published as before", { timeout: 180_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true });
  t.after(f.close);
  const owner = await f.login();
  let artworkPath = "";
  const song = await f.publish(owner, {
    beforeSeal: async (submissionId, postId) => {
      artworkPath = `/api/public/posts/${postId}/artwork`;
      // Added, then thought better of.
      const path = `/api/uploads/${submissionId}/artwork`;
      assert.equal((await owner.write(path, "PUT", jpeg)).status, 200);
      assert.equal((await owner.write(path, "DELETE", "")).status, 200);
    },
  });
  const { post } = await f.assertPublicSong(song);
  assert.equal("artworkUrl" in post, false);
  assert.equal((await f.application.fetch(artworkPath)).status, 404);
});
