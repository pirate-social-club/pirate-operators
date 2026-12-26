import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateCommunityAppInput, type CommunityAppInput } from "../contracts/community-app.contract.ts";
import { initCommunityApp, resolveDefaultSourceCommit } from "./init-community-app.ts";
import { composeAdaptiveForegroundRgba, decodePngRgba, encodePngRgba } from "./png-tools.ts";
import { sha256 } from "./android-build.ts";

export type Flags = Partial<Record<string, string>>;
export const schema = "pirate.android-launch/1";
export const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
export const identity = (app: CommunityAppInput) => ({
  applicationId: app.android.applicationId, communityId: app.communityId, canonicalOrigin: app.canonicalOrigin,
});

export function previous(from: string) {
  const record = JSON.parse(readFileSync(join(from, "record.json"), "utf8"));
  const input = join(from, "input/community-app.json");
  const app = validateCommunityAppInput(JSON.parse(readFileSync(input, "utf8")));
  if (record.schema !== schema || !["init", "test", "build", "update", "recovered"].includes(record.kind) ||
      Object.entries(identity(app)).some(([k,v]) => v !== record[k]) ||
      app.android.versionName !== record.versionName || app.android.versionCode !== record.versionCode ||
      record.sourceCommit !== app.sourceCommit || record.inputSha256 !== sha256(input) ||
      app.features.signIn || app.features.study || app.branding.iconPath !== "icon-1024.png") {
    throw new Error("Saved identity or input changed. Start with an intact output folder and use flags for edits.");
  }
  const logo = join(from, "input/icon-1024.png");
  if (record.iconSha256 !== sha256(logo)) throw new Error("Saved logo changed. Restore the original and use --icon.");
  const signed = ["build", "update", "recovered"].includes(record.kind);
  if (signed && (!/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(record.signingCertSha256) ||
      record.installedPackage !== app.android.applicationId || record.apkSha256 !== sha256(join(from, "app-release.apk")) ||
      (record.aabSha256 && existsSync(join(from, "app-release.aab")) && record.aabSha256 !== sha256(join(from, "app-release.aab"))))) {
    throw new Error("Restore the complete previous signed release folder before updating.");
  }
  return { app, logo, signed, recovered: record.kind === "recovered", fingerprint: signed ? String(record.signingCertSha256) : undefined,
    support: record.explicitSupport === true, privacy: record.explicitPrivacy === true };
}

function checkContrast(app: CommunityAppInput) {
  const luminance = (color: string) => [0.2126, 0.7152, 0.0722].reduce((total, weight, i) => {
    const c = parseInt(color.slice(1 + 2*i, 3 + 2*i), 16) / 255;
    return total + weight * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0.05);
  const { foregroundHex, accentHex, backgroundHex, surfaceHex } = app.branding;
  for (const bg of [backgroundHex, surfaceHex]) {
    for (const [fg, min] of [[foregroundHex, 4.5], [accentHex, 3]] as const) {
      const ratio = luminance(fg) / luminance(bg);
      if (Math.max(ratio, 1 / ratio) < min) {
        throw new Error("Low contrast between " + fg + " and " + bg + ". Choose colors with at least " + min + ":1 contrast.");
      }
    }
  }
}

// Prefer complete words in generated labels. A single long word still fits
// without splitting a grapheme. Android and the input contract count UTF-16.
export function fitLabel(name: string, limit: number) {
  if (name.length <= limit) return name;
  let prefix = "";
  for (const {segment} of new Intl.Segmenter().segment(name)) {
    if (prefix.length + segment.length > limit) break;
    prefix += segment;
  }
  const stop = name.lastIndexOf(" ", prefix.length);
  return (stop > 0 ? name.slice(0, stop) : prefix).trim();
}

function settings(base: CommunityAppInput, flags: Flags, update: boolean, sourceCommit: string) {
  const old = base.android;
  const versionCode = Number(flags["version-code"] ?? old.versionCode + Number(update));
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2100000000 ||
      (update && versionCode <= old.versionCode)) {
    throw new Error("Choose an increasing --version-code from 1 through 2100000000.");
  }
  const versionName = flags["version-name"] ??
    (update ? old.versionName.replace(/\d+$/, (n) => String(Number(n) + 1)) : old.versionName);
  if (flags.from && flags["android-app-id"] && flags["android-app-id"] !== old.applicationId) {
    throw new Error("Cannot change applicationId for a saved identity. Start a separate app with its origin.");
  }
  const downloadUrl = flags["download-url"] ?? old.downloadUrl;
  if (downloadUrl === base.canonicalOrigin + "/") throw new Error("Use a dedicated --download-url outside the community homepage.");
  if (old.downloadUrl && downloadUrl !== old.downloadUrl) {
    throw new Error("Keep the original --download-url so earlier installations can still reach the update page.");
  }
  const backgroundHex = flags["background-hex"] ?? base.branding.backgroundHex;
  const displayName = flags["display-name"] ?? base.displayName;
  const app = validateCommunityAppInput({
    ...base, sourceCommit,
    displayName,
    shortName: flags["short-name"] ?? (flags.from ? base.shortName : fitLabel(displayName, 16) || base.shortName),
    android: { applicationId: flags["android-app-id"] ?? old.applicationId, versionCode, versionName,
      ...(downloadUrl ? { downloadUrl } : {}) },
    legal: {
      ...base.legal, supportUrl: flags["support-url"] ?? base.legal.supportUrl,
      privacyPolicyUrl: flags["privacy-url"] ?? base.legal.privacyPolicyUrl,
      ...(flags["terms-url"] ? { termsUrl: flags["terms-url"] } : {}),
    },
    branding: {
      ...base.branding, backgroundHex, adaptiveBackgroundHex: backgroundHex,
      accentHex: flags["accent-hex"] ?? base.branding.accentHex,
      surfaceHex: flags["surface-hex"] ?? base.branding.surfaceHex,
      foregroundHex: flags["foreground-hex"] ?? base.branding.foregroundHex,
    },
  });
  if (app.android.applicationId === "club.pirate.listener.demo") throw new Error("Choose a unique --android-app-id outside the preview.");
  if (app.android.applicationId.endsWith(".trial")) throw new Error("The .trial suffix is reserved for test builds.");
  checkContrast(app);
  return app;
}

export function trial(app: CommunityAppInput): CommunityAppInput {
  const applicationId = app.android.applicationId + ".trial";
  if (applicationId.length > 128) throw new Error("Use a shorter --android-app-id. Leave six characters for .trial.");
  const shortName = fitLabel(app.shortName, 11);
  return validateCommunityAppInput({ ...app, shortName: (shortName.trim() + " Test").trim(),
    android: { applicationId, versionName: app.android.versionName, versionCode: app.android.versionCode } });
}

async function downloadAvatar(origin: string, work: string) {
  const response = await fetch(origin + "/api/public/community/avatar.jpg", {
    redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || !response.body) throw new Error("Could not download the community avatar. Supply --icon.");
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    if (size > 16 * 1024 * 1024) throw new Error("Avatar exceeds 16 MB. Supply --icon.");
    parts.push(part);
  }
  const file = join(work, "avatar.jpg");
  writeFileSync(file, Buffer.concat(parts));
  return file;
}

async function pageDigest(url: string) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000),
    headers: {accept: "text/html, text/plain;q=0.9, */*;q=0.1"} });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    const target = response.headers.get("location");
    const hint = target ? " Redirected to " + new URL(target, url).origin + new URL(target, url).pathname : "";
    throw new Error("HTTP " + response.status + ". Use a direct public URL without redirects." + hint);
  }
  const digest = createHash("sha256");
  let content = false;
  for await (const chunk of response.body) {
    digest.update(chunk);
    if (!content && chunk.some((byte: number) => byte > 32)) content = true;
  }
  if (!content) throw new Error("The page is empty.");
  return digest.digest("hex");
}

export async function checkPages(app: CommunityAppInput) {
  // Community deployments can return the homepage for a missing static route.
  // Compare bytes on that host only. A reachable document still needs human review.
  let home: Promise<string | undefined> | undefined;
  for (const [field,url] of Object.entries(app.legal)) {
    try {
      const digest = await pageDigest(url);
      const page = new URL(url);
      if (page.origin === app.canonicalOrigin && page.pathname !== "/") {
        home ??= pageDigest(app.canonicalOrigin + "/").catch(() => undefined);
        if (digest === await home) throw new Error("This path returns the community homepage. Supply a dedicated page.");
      }
    } catch (e) {
      throw new Error("Check " + field + ". " + (e as Error).message);
    }
  }
}

export async function prepareProject(work: string, result: string, flags: Flags, origin: string | undefined,
  prior: ReturnType<typeof previous> | undefined, update: boolean, liveCheck: boolean) {
  const sourceCommit = resolveDefaultSourceCommit();
  let avatar = false;
  let postCount: number | undefined;
  const source = !prior || liveCheck ? await initCommunityApp({
    outDir: join(work, "source"), sourceCommit,
    origin: prior?.app.canonicalOrigin ?? origin,
    bootstrapFile: flags["bootstrap-file"], communityFile: flags["community-file"],
    // A site without an avatar still serves a neutral PWA icon. Generate
    // the community-colored mark in that case, and fetch the actual avatar otherwise.
    skipRemoteIcon: true,
    supportUrl: flags["support-url"] ?? prior?.app.legal.supportUrl,
    privacyPolicyUrl: flags["privacy-url"] ?? prior?.app.legal.privacyPolicyUrl,
    accentHex: flags["accent-hex"], foregroundHex: flags["foreground-hex"],
    backgroundHex: flags["background-hex"], surfaceHex: flags["surface-hex"],
    displayName: flags["display-name"], shortName: flags["short-name"],
    onProfile(profile) {
      avatar = profile.avatarUrl === "/api/public/community/avatar.jpg";
      if (Array.isArray(profile.posts)) postCount = profile.posts.length;
    },
  }) : undefined;
  if (source && prior && (source.input.communityId !== prior.app.communityId ||
      source.input.canonicalOrigin !== prior.app.canonicalOrigin)) {
    throw new Error("The online community identity no longer matches this app.");
  }
  if (postCount === 0) console.error("The community feed is empty. Add playable music before testing a release.");
  const app = settings(prior?.app ?? source!.input, flags, update, sourceCommit);
  const logo = flags.icon ? resolve(flags.icon) : prior?.logo ??
    (origin && avatar ? await downloadAvatar(app.canonicalOrigin, work) : source!.iconPath);
  if (!flags.icon && !prior && !avatar) console.error("Using the generated logo. Supply --icon to use your own artwork.");
  const store = join(result, "store");
  const input = join(result, "input");
  mkdirSync(store);
  mkdirSync(input);
  const brand = app.branding;
  const art = spawnSync("java", ["-Djava.awt.headless=true", "-Xmx384m", join(import.meta.dirname, "AndroidArtwork.java"),
    logo, store, brand.backgroundHex, brand.accentHex, brand.foregroundHex, app.displayName,
    resolve(import.meta.dirname, "../templates/android/app/src/main/res/font/listener_inter.ttf")], { encoding: "utf8" });
  if (art.status !== 0) throw new Error("Cannot prepare artwork. Check the JDK and --icon PNG or JPEG. " +
    (art.error?.message ?? art.stderr.split("\n").filter(line => !/^\s+at |^Picked up /.test(line)).slice(0,2).join(" ")));
  if (statSync(join(store, "icon-512.png")).size > 1024 * 1024) throw new Error("Choose a simpler logo for a store icon under 1 MB.");
  const icon = join(input, brand.iconPath);
  renameSync(join(store, "normalized.png"), icon);
  const fg = composeAdaptiveForegroundRgba(decodePngRgba(readFileSync(icon)));
  writeFileSync(join(input, brand.adaptiveForegroundPath!), encodePngRgba(fg.width, fg.height, fg.rgba));
  writeFileSync(join(input, "community-app.json"), json(app));
  if (app.displayName.length > 30) console.error("Choose a Play title of at most 30 characters.");
  return { app, postCount, iconSha256: sha256(icon) };
}
