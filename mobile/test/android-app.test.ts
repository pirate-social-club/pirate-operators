import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { decodePngRgba } from "../scripts/png-tools.ts";
import { verifyScaffoldOutput } from "../scripts/scaffold-community-app.ts";

const mobile = resolve(import.meta.dirname, "..");
const command = join(mobile, "scripts/android-app.ts");
const read = (dir: string, path: string) => JSON.parse(readFileSync(join(dir, path), "utf8"));

function operator(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "android operator "));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const pin = { communityId: "0x" + "51".repeat(32), canonicalOrigin: "https://music.example.org" };
  const bootstrap = { ...pin, schema: "pirate.community-client-config/1", apiBase: "/api",
    protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [] };
  const community = { ...pin, name: "Evening club", description: "Music for the evening", posts: [] };
  writeFileSync(join(root, "bootstrap.json"), JSON.stringify(bootstrap));
  writeFileSync(join(root, "community.json"), JSON.stringify(community));
  const offline = ["--bootstrap-file", "bootstrap.json", "--community-file", "community.json"];
  const run = (args: string[], expected?: RegExp, env = {}) => {
    const r = spawnSync(process.execPath, [command, ...args], {
      encoding: "utf8", env: { ...process.env, ...env }, cwd: root,
    });
    if (!expected) assert.equal(r.status, 0, r.stderr);
    else {
      assert.notEqual(r.status, 0, r.stdout);
      assert.match(r.stderr, expected);
      assert.doesNotMatch(r.stderr, /\n\s+at |hidden-placeholder/);
    }
    return r.stdout;
  };
  return { root, run, offline, pin };
}

test("doctor and help work outside the repository and diagnose an incomplete SDK", (t) => {
  const { run, root } = operator(t);
  assert.match(run(["--help"]), /test https:/);
  run(["doctor"], /platforms;android-36/, { ANDROID_HOME: root, ANDROID_SDK_ROOT: root });
  run(["test", "https://music.example.org/", "--out", "test"], /platforms;android-36/,
    { ANDROID_HOME: root, ANDROID_SDK_ROOT: root });
  assert.ok(!existsSync(join(root, "test")));
});

test("init creates a verified Android-only app, store art and a reusable operator input", (t) => {
  const { root, run, offline, pin } = operator(t);
  const out = join(root, "first app");
  run(["init", ...offline, "--out", out, "--icon", join(mobile, "fixtures/communities/alpha/icon-1024.png")]);
  const manifest = read(out, "input/community-app.json");
  assert.equal(manifest.android.applicationId, "org.example.music.listener");
  assert.equal(manifest.sourceCommit, execFileSync("git", ["rev-parse","HEAD"], { cwd: mobile, encoding: "utf8" }).trim());
  assert.equal(manifest.communityId, pin.communityId);
  assert.equal(read(out,"record.json").kind, "init");
  assert.ok(!existsSync(join(out, "project/ios")));
  const verified = verifyScaffoldOutput(join(out, "project"));
  assert.equal(verified.receipt.androidApplicationId, manifest.android.applicationId);
  const icon = readFileSync(join(out, "store/icon-512.png"));
  assert.ok(icon.length <= 1024 * 1024 && icon[25] === 6);
  const { width, height } = decodePngRgba(icon);
  assert.deepEqual([width, height], [512, 512]);
  const feature = readFileSync(join(out, "store/feature-graphic.png"));
  assert.equal(feature[25], 2);
  const banner = decodePngRgba(feature);
  assert.equal(banner.width, 1024);
  assert.equal(banner.height, 500);
  const second = join(root,"second");
  run(["init","--from",out,"--out",second,"--icon",join(mobile,"fixtures/communities/beta/icon-1024.png")]);
  const adaptive = "input/adaptive-foreground.png";
  assert.notDeepEqual(readFileSync(join(out,adaptive)),readFileSync(join(second,adaptive)));
  assert.deepEqual(readFileSync(join(second,adaptive)),
    readFileSync(join(second,"project/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground_bitmap.png")));
  assert.equal(read(second,"input/community-app.json").android.applicationId,manifest.android.applicationId);
  run(["init",...offline,"--out",out], /already exists/);
  assert.deepEqual(read(out,"input/community-app.json"),manifest);
  manifest.android.applicationId = "org.example.switched";
  writeFileSync(join(out, "input/community-app.json"),JSON.stringify(manifest));
  run(["init","--from",out,"--out","switched"],/identity|applicationId/);
  assert.ok(!existsSync(join(root,"switched")));
});

test("invalid settings, missing release requirements and conflicting folders leave no partial app", (t) => {
  const { root, run, offline } = operator(t);
  for (const [flags, reason] of [
    [["--android-app-id", "not-a-valid-id"],/android-app-id/],
    [["--version-code", "2100000001"],/version-code|versionCode/],
    [["--foreground-hex", "#0A0A0A"],/contrast/],
    [["--icon", "community.json"],/PNG|JPEG/],
  ] as const) {
    run(["init", ...offline, "--out", "new", ...flags],reason);
    assert.ok(!existsSync(join(root,"new")));
  }
  run(["init", "https://music.example.org/wrong", "--out", "new"], /origin|HTTPS/);
  run(["init", ...offline, "--out", "new"]);
  run(["update","--from","new","--out","wrong"], /previous release|signed release/);
  run(["build","--from","new","--out","wrong","--offline"], /support-url|privacy-url/,
    { PIRATE_SIGNING_STORE_PASSWORD: "hidden-placeholder" });
  assert.ok(!existsSync(join(root,"wrong")));
  mkdirSync(join(root,"already"));
  const old = spawnSync(process.execPath, [join(mobile, "scripts/init-community-app.ts"),...offline,
    "--out-dir","inputs","--scaffold-out","already"], { cwd:root, encoding:"utf8" });
  assert.notEqual(old.status,0);
  assert.match(old.stderr,/output_directory_exists/);
  assert.ok(!existsSync(join(root,"inputs")));
});

test("the public download directory survives regeneration and stays out of unrelated apps", (t) => {
  const { root, run, offline } = operator(t);
  for (const url of ["https://localhost/app/", "http://music.example.org/", "https://music.example.org/?token=x",
    "https://music.example.org/a/#section", "https://music.example.org/download.apk"]) {
    run(["init", ...offline, "--out", "bad", "--download-url", url], /download-url/);
    assert.ok(!existsSync(join(root,"bad")));
  }
  const url = "https://downloads.example.org/android/";
  run(["init", ...offline, "--out", "one", "--download-url", url]);
  run(["init", "--from", "one", "--out", "two"]);
  for (const dir of ["one","two"]) {
    assert.equal(read(root,dir + "/input/community-app.json").android.downloadUrl, url);
    assert.equal(read(root,dir + "/project/android/app/src/main/assets/community-app-config.json").downloadUrl, url);
    assert.ok(!existsSync(join(root, dir, "public")));
  }
  run(["init","--from","two","--out","wrong","--download-url","https://other.example.org/"], /download-url/);
  run(["verify","--from","one"], /signed release/);
  run(["init", ...offline, "--out", "three"]);
  assert.equal(read(root,"three/project/android/app/src/main/assets/community-app-config.json").downloadUrl, undefined);
});
