// Build a separate, offline, debug-only Android project. The community generator
// never imports this file or traverses the preview source tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { MobileAppRuntimeConfig } from "../contracts/community-app.contract.ts";
import { scaffoldCommunityApp, verifyScaffoldOutput } from "./scaffold-community-app.ts";

const script = fileURLToPath(import.meta.url);
const mobile = resolve(dirname(script), "..");
const preview = join(mobile, "preview/android");
const speech = resolve(mobile, "../apps/web/src/telegram/guest-trial-audio");
const java = "java/club/pirate/community/listener";
const id = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const save = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");

function buildLibrary(folder: string, config: MobileAppRuntimeConfig): void {
  assert.equal(config.canonicalOrigin, "https://demo.test");
  assert.equal(config.appIdentifier, "club.pirate.listener.demo");
  assert.deepEqual(config.features, { songsListener: true });
  mkdirSync(folder, { recursive: true });
  const { canonicalOrigin, communityId } = config;
  const pin = { canonicalOrigin, communityId };
  const authorId = id(71);

  // Pin the IDs to the original spoken samples. An unrelated new fixture
  // must not change what a saved ID or practice streak refers to.
  const order = ["midnight-waves", "harbor-lights", "paper-boats", "silver-rain", "red-horizon", "night-ferry"];
  const files: { file: string; text: string }[] = read(join(speech, "manifest.json")).files;
  const clips = order.map((slug, index) => {
    const file = "song-" + slug + ".mp3";
    const entry = files.find((row) => row.file === file);
    assert.ok(entry?.text, "Missing speech fixture " + file);
    const path = join(speech, file);
    cpSync(path, join(folder, (index + 1) + ".mp3"));
    const title = slug.split("-").map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
    return { path, title, lyrics: entry.text.split(". ... ").join("\n") };
  });
  execFileSync("ffmpeg", [
    "-nostdin", "-v", "error", ...clips.flatMap(({ path }) => ["-i", path]),
    "-filter_complex", "[0:a][1:a][2:a][3:a][4:a][5:a]concat=n=6:v=0:a=1[a]",
    "-map", "[a]", "-ar", "44100", "-b:a", "128k", join(folder, "0.mp3"),
  ]);
  const mix = { title: "Harbor Mix", lyrics: clips.map((clip) => clip.title + "\n" + clip.lyrics).join("\n\n") };
  const posts = [mix, ...clips].map(({ title, lyrics }, i) => {
    const postId = id(i + 1);
    const path = "/api/public/posts/" + postId;
    const row = {
      ...pin,
      manifest: {
        ...pin, schema: "pirate.community-post/1", postId, authorId, title, language: "en", rating: "general",
      },
      transactionHash: id(170 + i),
      audioUrl: path + "/audio",
      artworkUrl: path + "/artwork",
      lyricsText: lyrics,
      artist: i === 0 ? "All six clips · Spoken word" : "The Tidewater",
    };
    save(join(folder, i + ".json"), row);
    return row;
  });
  save(join(folder, "bootstrap.json"), {
    ...pin, schema: "pirate.community-client-config/1", protocolVersions: [1], apiBase: "/api",
    defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
  });
  save(join(folder, "community.json"), {
    ...pin, name: config.displayName, description: "Offline preview with six spoken samples.",
  });
  save(join(folder, "feed.json"), { ...pin, schema: "pirate.community-feed/1", posts, older: null });
  save(join(folder, "authors.json"), {
    ...pin, schema: "pirate.community-profile-list/1",
    profiles: [{
      ...pin, schema: "pirate.community-profile/1", authorId, displayName: config.shortName,
      revision: 1, avatarRef: null, coverRef: null, bio: null,
    }],
  });
}

export function prepareAndroidPreview({ outDir, sourceCommit }: { outDir: string; sourceCommit: string }): string {
  const temp = mkdtempSync(join(tmpdir(), "android-preview-"));
  try {
    const alpha = join(mobile, "fixtures/communities/alpha");
    const base = read(join(alpha, "community-app.json"));
    const inputPath = join(temp, "community-app.json");
    for (const image of ["icon-1024.png", "adaptive-foreground.png"]) cpSync(join(alpha, image), join(temp, image));
    save(inputPath, {
      ...base, sourceCommit, canonicalOrigin: "https://demo.test",
      displayName: "Harbor Collective", shortName: "Pirate Demo",
      android: { applicationId: "club.pirate.listener.demo", versionName: "0.5.0", versionCode: 5 },
      branding: { ...base.branding, accentHex: "#155DFC", surfaceHex: "#171717", foregroundHex: "#D2D4D7" },
      legal: { supportUrl: "https://demo.test/support", privacyPolicyUrl: "https://demo.test/privacy" },
    });
    const root = join(temp, "base");
    const receipt = scaffoldCommunityApp({ inputPath, outDir: root, platforms: ["android"] });
    assert.equal(verifyScaffoldOutput(root).checkedFiles, receipt.files.length);

    mkdirSync(outDir);
    const project = join(outDir, "android");
    cpSync(join(preview, "src"), join(project, "app/src"), { recursive: true, force: false, errorOnExist: true });
    const shared = (relative: string) => cpSync(join(root, "android", relative), join(project, relative), {
      recursive: true, force: false, errorOnExist: true,
    });
    for (const file of [
      "gradle", "gradlew", "gradlew.bat", "gradle.properties", "settings.gradle.kts", "build.gradle.kts",
      "app/src/main/AndroidManifest.xml", "app/src/main/assets", "app/src/main/res", "app/src/main/resources",
      "app/src/test", "app/src/debug/" + java + "/ListenerHttp.kt",
    ]) shared(file);
    for (const name of [
      "ListenerModel", "ListenerWire", "PublicApi", "PlaybackService", "SavedSongs",
      "ListenerVisuals", "SongLibrary", "SongPlayer",
    ]) shared("app/src/main/" + java + "/" + name + ".kt");
    chmodSync(join(project, "gradlew"), 0o755);
    cpSync(join(preview, "build.gradle.kts"), join(project, "app/build.gradle.kts"));
    cpSync(join(preview, "check-preview.mjs"), join(project, "check-preview.mjs"));
    const config = read(join(project, "app/src/main/assets/community-app-config.json"));
    buildLibrary(join(project, "app/src/debug/assets/demo"), config);
    save(join(project, "PROVENANCE.json"), {
      ...read(join(root, "android/PROVENANCE.json")),
      androidPreview: read(join(preview, "PROVENANCE.json")),
    });
    return project;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const { values } = parseArgs({ options: { "out-dir": { type: "string" }, "source-commit": { type: "string" } } });
  assert.ok(values["out-dir"], "Specify --out-dir with a new directory");
  const sourceCommit = values["source-commit"] ??
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: mobile, encoding: "utf8" }).trim();
  console.log(prepareAndroidPreview({ outDir: resolve(values["out-dir"]), sourceCommit }));
}
