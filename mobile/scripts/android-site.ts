import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CommunityAppInput } from "../contracts/community-app.contract.ts";
import { sha256 } from "./android-build.ts";
import { json, previous } from "./android-project.ts";

type Artifact = { apkSha256: string, signingCertSha256: string };
const apkName = (code: number, digest: string) => "android-" + code + "-" + digest.slice(0, 16) + ".apk";
const html = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function ink(background: string) {
  const l = [0.2126,0.7152,0.0722].reduce((sum, weight, i) => {
    const c = parseInt(background.slice(1 + 2*i, 3 + 2*i),16) / 255;
    return sum + weight * (c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
  },0);
  return l > .18 ? "#111111" : "#ffffff";
}

export function writeSite(result: string, app: CommunityAppInput, artifact: Artifact, notes: string, live: boolean) {
  const dir = join(result, "public");
  mkdirSync(dir);
  const { versionName, versionCode, applicationId, downloadUrl } = app.android;
  const { apkSha256, signingCertSha256 } = artifact;
  const file = apkName(versionCode, apkSha256);
  copyFileSync(join(result, "app-release.apk"), join(dir, file));
  const bytes = lstatSync(join(dir,file)).size;
  const manifest = {
    schema: "pirate.android-download/1", minSdk: 26, releasedAt: new Date().toISOString(), applicationId, versionCode, versionName, communityId: app.communityId,
    canonicalOrigin: app.canonicalOrigin, downloadUrl, notes, file, bytes, apkSha256, signingCertSha256,
  };
  writeFileSync(join(dir, "latest.json"), json(manifest));
  writeFileSync(join(dir, file + ".sha256"), apkSha256 + "  " + file + "\n");
  const logo = readFileSync(join(result, "store/icon-512.png")).toString("base64");
  const fields: Record<string,string> = {
    name: app.displayName, icon: "data:image/png;base64," + logo, accent: app.branding.accentHex,
    ink: ink(app.branding.accentHex), origin: app.canonicalOrigin, host: new URL(app.canonicalOrigin).host,
    support: app.legal.supportUrl, privacy: app.legal.privacyPolicyUrl, file, version: versionName,
    code: String(versionCode), package: applicationId, size: (bytes/1_000_000).toFixed(1) + " MB",
    hash: apkSha256, certificate: signingCertSha256, notes, rehearsal: live ? "" : "Test build · Live site checks skipped",
  };
  // Use a single pass so a literal placeholder in a title or note stays literal.
  const page = readFileSync(join(import.meta.dirname, "download.html"), "utf8")
    .replace(/\{\{([a-z]+)\}\}/g, (_, key) => html(fields[key]!));
  writeFileSync(join(dir, "index.html"), page);
  const files = Object.fromEntries(readdirSync(dir).sort().map(name => [name, sha256(join(dir,name))]));
  if (files[file] !== apkSha256) throw new Error("Download differs from the checked signed APK.");
  return files;
}

async function checkRemote(url: URL, size: number, expected: string) {
  const response = await fetch(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(90000) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Expected HTTP 200 at " + url.href + ", received " + response.status);
  }
  const apk = url.pathname.endsWith(".apk");
  const type = response.headers.get("content-type")?.split(";")[0]?.toLowerCase();
  const cache = response.headers.get("cache-control") ?? "";
  if (apk && type !== "application/vnd.android.package-archive") {
    await response.body.cancel();
    throw new Error("Serve the APK as application/vnd.android.package-archive at " + url.href);
  }
  if (!apk && !url.pathname.endsWith(".sha256") && !/(?:^|,|\s)(?:no-cache|no-store|max-age=0)(?:,|\s|$)/i.test(cache)) {
    await response.body.cancel();
    throw new Error("Set Cache-Control to no-cache for " + url.href);
  }
  const digest = createHash("sha256");
  let count = 0;
  for await (const part of response.body) {
    count += part.length;
    if (count > size) break;
    digest.update(part);
  }
  if (count !== size || digest.digest("hex") !== expected) {
    throw new Error("Published file differs from this release. Check the release folder and cache at " + url.href);
  }
}

export async function verifySite(from: string, online: boolean, prior = previous(from)) {
  if (!prior.signed) throw new Error("Choose a signed release folder with --from.");
  const record = JSON.parse(readFileSync(join(from, "record.json"), "utf8"));
  if (!record.publicFiles) throw new Error("No download page in this legacy release. Use update to create one.");
  const { versionCode, downloadUrl, applicationId } = prior.app.android;
  const dir = join(from,"public");
  const file = apkName(versionCode, record.apkSha256);
  const names = ["index.html","latest.json",file,file + ".sha256"].sort();
  if (!lstatSync(dir).isDirectory() || json(readdirSync(dir).sort()) !== json(names) ||
      json(Object.keys(record.publicFiles).sort()) !== json(names) || record.publicFiles[file] !== record.apkSha256) {
    throw new Error("The public folder must contain only the four recorded release files.");
  }
  for (const name of names) {
    const path = join(dir,name);
    if (!lstatSync(path).isFile() || record.publicFiles[name] !== sha256(path)) {
      throw new Error("Changed download file " + name + ". Restore the original release.");
    }
  }
  const info = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
  if (info.applicationId !== applicationId || info.versionCode !== versionCode || info.file !== file ||
      info.signingCertSha256 !== prior.fingerprint || info.apkSha256 !== record.apkSha256 ||
      info.communityId !== prior.app.communityId || info.downloadUrl !== downloadUrl) {
    throw new Error("Published app identity does not match the release.");
  }
  if (online) {
    if (!downloadUrl) throw new Error("This release has no --download-url for online comparison.");
    for (const name of ["latest.json", "index.html", file + ".sha256", file]) {
      const url = new URL(name === "index.html" ? "./" : name, downloadUrl);
      await checkRemote(url, lstatSync(join(dir,name)).size, record.publicFiles[name]);
    }
  }
  return { file, versionCode, applicationId, downloadUrl };
}
