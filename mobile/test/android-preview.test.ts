import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareAndroidPreview } from "../scripts/prepare-android-preview.ts";

test("the phone preview builds an offline library in a fresh directory and never overwrites it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "listener-preview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outDir = join(root, "preview");
  const sourceCommit = "e28a81e1d34ffd2751411a68f54863cadb699454";
  prepareAndroidPreview({ outDir, sourceCommit });
  const src = join(outDir, "android/app/src");
  const demo = join(src, "debug/assets/demo");
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const config = read(join(src, "main/assets/community-app-config.json"));
  assert.equal(config.canonicalOrigin, "https://demo.test");
  assert.equal(config.appIdentifier, "club.pirate.listener.demo");
  assert.equal(config.sourceCommit, sourceCommit);
  assert.deepEqual(config.features, { songsListener: true });
  assert.ok(!("mobileAuth" in config));
  const feed = read(join(demo, "feed.json"));
  assert.equal(feed.communityId, config.communityId);
  assert.equal(feed.posts.length, 7);
  const ids = new Set<string>();
  let total = 0;
  let mix = 0;
  for (const [index, post] of feed.posts.entries()) {
    const id = post.manifest.postId;
    assert.equal(post.communityId, config.communityId);
    assert.equal(post.canonicalOrigin, config.canonicalOrigin);
    assert.equal(post.audioUrl, `/api/public/posts/${id}/audio`);
    assert.equal(BigInt(id), BigInt(index + 1));
    assert.ok(!ids.has(id));
    ids.add(id);
    assert.deepEqual(read(join(demo, index + ".json")), post);
    const audio = join(demo, index + ".mp3");
    const duration = Number(execFileSync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audio,
    ], { encoding: "utf8" }));
    assert.ok(duration > 5);
    if (index === 0) mix = duration;
    else total += duration;
  }
  assert.ok(Math.abs(mix - total) < 1);
  assert.throws(() => prepareAndroidPreview({ outDir, sourceCommit }), /EEXIST/);
  assert.deepEqual(read(join(demo, "feed.json")), feed);
});
