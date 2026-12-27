// Inspect the built package, independent of source-set and manifest merging.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const apk = join(root, "app/build/outputs/apk/debug/app-debug.apk");
const sdk = process.env.ANDROID_HOME;
assert.ok(sdk, "Set ANDROID_HOME");
const tools = join(sdk, "build-tools/35.0.0");
const appId = "club.pirate.listener.demo";
const extract = (file) => execFileSync("unzip", ["-p", apk, file], { maxBuffer: 4 * 1024 * 1024 });
const json = (file) => JSON.parse(extract(file));
execFileSync(join(tools, "apksigner"), ["verify", apk]);
const badging = execFileSync(join(tools, "aapt"), ["dump", "badging", apk], { encoding: "utf8" });
const config = json("assets/community-app-config.json");
assert.equal(config.appIdentifier, appId);
assert.equal(config.canonicalOrigin, "https://demo.test");
assert.deepEqual(config.features, { songsListener: true });
assert.ok(!("mobileAuth" in config));
assert.ok(badging.startsWith(`package: name='${appId}' versionCode='${config.version.code}' versionName='${config.version.name}'`));
assert.ok(badging.includes("application-debuggable"));
assert.ok(badging.includes("application-label:'Harbor Collective'"));
assert.ok(badging.includes("launchable-activity: name='club.pirate.community.listener.MainActivity'"));
assert.ok(badging.includes("targetSdkVersion:'36'") && badging.includes("sdkVersion:'26'"));
const allowed = new Set([
  appId + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
  "android.permission.ACCESS_NETWORK_STATE", "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK", "android.permission.WAKE_LOCK",
]);
const permissions = [...badging.matchAll(/^uses-permission(?:-sdk-\d+)?: name='([^']+)'/gm)].map((m) => m[1]);
assert.ok(permissions.includes("android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK"));
for (const permission of permissions) assert.ok(allowed.has(permission), "Unexpected permission " + permission);

const feed = json("assets/demo/feed.json");
assert.equal(feed.posts.length, 7);
assert.equal(feed.communityId, config.communityId);
assert.equal(feed.canonicalOrigin, config.canonicalOrigin);
for (const [i, post] of feed.posts.entries()) {
  assert.deepEqual(post, json("assets/demo/" + i + ".json"));
  assert.equal(post.communityId, config.communityId);
  assert.equal(BigInt(post.manifest.postId), BigInt(i + 1));
  const audio = extract("assets/demo/" + i + ".mp3");
  assert.ok(audio.equals(readFileSync(join(root, "app/src/debug/assets/demo", i + ".mp3"))));
  execFileSync("ffmpeg", ["-v", "error", "-xerror", "-threads", "1", "-i", "pipe:0", "-f", "null", "-"], { input: audio });
}
for (let i = 1; i <= 6; i++) {
  const clip = extract(`res/raw/harbor${i}.mp4`);
  assert.ok(clip.equals(readFileSync(join(root, "app/src/debug/res/raw", "harbor" + i + ".mp4"))));
  const { streams } = JSON.parse(execFileSync("ffprobe", [
    "-v", "error", "-show_entries", "stream=codec_name,width,height,duration", "-of", "json", "pipe:0",
  ], { input: clip }));
  assert.equal(streams.length, 1);
  const [video] = streams;
  assert.equal(video.codec_name, "h264");
  assert.equal(video.width, 360);
  assert.equal(video.height, 720);
  assert.ok(Number(video.duration) >= 9);
}
console.log(JSON.stringify({
  package: appId, version: config.version, sourceCommit: config.sourceCommit, permissions,
  offlineTracks: feed.posts.length, videoLoops: 6,
  apkSha256: createHash("sha256").update(readFileSync(apk)).digest("hex"),
}, null, 2));
