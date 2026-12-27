import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { writeSite, verifySite } from "./android-site.ts";
import { assemble, doctor, prepareEnvironment, sha256, signingKey } from "./android-build.ts";
import { checkPages, fitLabel, identity, json, prepareProject, previous, schema, trial, type Flags } from "./android-project.ts";
import { scaffoldCommunityApp, verifyScaffoldOutput } from "./scaffold-community-app.ts";

const usage = `Make an Android Songs listener. Run from the kit directory.
  sh android doctor
  sh android test https://music.example.org --out trial
  sh android init https://music.example.org --out studio
  sh android build --from trial --keystore ~/keys/upload.p12 --out v1 \\
    --download-url https://downloads.example.org/android/ \\
    --support-url https://music.example.org/help --privacy-url https://music.example.org/app-privacy
  sh android update --from v1 --keystore ~/keys/upload.p12 --out v2 --notes "New artwork"
  sh android verify --from v2 [--online]
  sh android recover --from-apk signed.apk --keystore ~/keys/upload.p12 --out recovered
  Add --play-bundle to build or update only when you also need an AAB.

Choose one input: HTTPS origin, --from FOLDER, or --bootstrap-file FILE --community-file FILE.
Use --offline with saved inputs and a populated Gradle cache to skip online checks.
Choose a new --out FOLDER or use the default android-COMMAND.
Branding: --icon PNG_OR_JPEG --display-name TEXT --short-name TEXT --android-app-id ID
Colors: --background-hex --surface-hex --foreground-hex --accent-hex (quote #RRGGBB)
Release: --version-name X.Y.Z --version-code N --terms-url URL --alias upload
Use a PKCS12 keystore with a single password. A terminal prompts without echo.
See README.md for direct downloads, phone tests and key recovery.`;

function args() {
  const options = {
    "play-bundle": { type: "boolean" }, help: { type: "boolean" }, online: { type: "boolean" }, offline: { type: "boolean" },
    ...Object.fromEntries(["from", "from-apk", "out", "bootstrap-file", "community-file", "icon", "android-app-id",
      "display-name", "short-name", "accent-hex", "foreground-hex", "background-hex", "surface-hex",
      "support-url", "privacy-url", "terms-url", "download-url", "notes", "version-code", "version-name", "keystore", "alias"]
      .map(k => [k, { type: "string" as const }])),
  } as const;
  const { values, positionals } = parseArgs({ options, allowPositionals: true });
  const { help, offline = false, online = false, "play-bundle": bundle = false, ...flags } = values as
    Flags & { help?: boolean, offline?: boolean, online?: boolean, "play-bundle"?: boolean };
  const [kind, origin, extra] = positionals;
  if (help || !kind) {
    console.log(usage);
    return;
  }
  if (extra || !["doctor","init","test","build","update","verify","recover"].includes(kind)) throw new Error(usage);
  for (const [key,value] of Object.entries(flags)) {
    if (!value?.trim()) throw new Error("Supply a value for --" + key);
  }
  if (online && kind !== "verify") throw new Error("Use --online with verify only.");
  if (bundle && kind !== "build" && kind !== "update") throw new Error("--play-bundle needs build or update.");
  if (flags["from-apk"] && kind !== "recover") throw new Error("Use --from-apk with recover.");
  return { kind, origin, offline, online, bundle, flags };
}

function checklist(release: boolean, verified: boolean, explicit: boolean) {
  return [
    "# Before sharing this app",
    "",
    "Read record.json for the package, version, origin, file hashes and build checks. Keep this entire directory.",
    verified ? "The origin and declared pages answered during this build. Review their content yourself."
      : "Online release checks were skipped. Confirm the community, songs and contact pages on a real phone.",
    explicit ? "Confirm the privacy page covers this app and the community's server logs."
      : "The test may use placeholder links. Specify --support-url and --privacy-url before release.",
    "",
    "1. Test songs, seeking, background playback, bookmarks, offline errors and both community links.",
    release ? "2. Run sh android verify --from PATH. Keep the whole release folder and the signing key backed up separately."
      : "2. Create a signed release before distributing the app. A trial is separate from a signed app.",
    "3. Verify distribution rights, privacy and support details, and reporting and moderation for your catalog.",
    release ? "4. Publish only public/ to your HTTPS directory. Upload the versioned APK and checksum first, then latest.json and index.html."
      : "4. Choose the permanent HTTPS download directory for --download-url.",
    "5. Return to the operator guide for update and recovery steps. The kit does not upload anything.",
    "",
    "Keep the AAB private if built. A phone installs the APK.",
    "",
  ].join("\n");
}

async function main() {
  const password = prepareEnvironment();
  const cli = args();
  if (!cli) return;
  const { kind, origin, offline, flags } = cli;
  if (kind === "recover") {
    if (offline || origin || !flags["from-apk"] || !flags.keystore || !flags.out ||
        Object.keys(flags).some(k => !["from-apk","keystore","out","alias"].includes(k))) {
      throw new Error("Use recover --from-apk RELEASE.apk --keystore KEY.p12 --out NEW_FOLDER [--alias NAME]");
    }
    doctor();
    const { recover } = await import("./android-recover.ts");
    await recover(flags["from-apk"], flags.out, flags.keystore, flags.alias ?? "upload", password);
    return;
  }
  if (kind === "verify") {
    if (!flags.from || origin || offline || Object.keys(flags).length !== 1) {
      throw new Error("Use sh android verify --from RELEASE_FOLDER [--online]");
    }
    const info = await verifySite(flags.from, cli.online);
    console.log("Verified " + info.applicationId + " build " + info.versionCode +
      (cli.online ? " locally and at " + info.downloadUrl : " in " + flags.from + "/public"));
    return;
  }
  if (kind === "doctor") {
    if (origin || offline || Object.keys(flags).length) throw new Error("Run sh android doctor without other arguments.");
    doctor();
    return;
  }
  const out = resolve(flags.out ?? "android-" + kind);
  if (existsSync(out)) throw new Error("Output already exists. Choose a new --out folder.");
  if (flags.from && out.startsWith(resolve(flags.from) + sep)) throw new Error("Choose an output outside the previous folder.");
  const release = kind === "build" || kind === "update";
  const notes = flags.notes?.trim() ?? "";
  if (notes && (!release || notes.length > 1500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(notes))) {
    throw new Error("Use --notes with build or update and at most 1500 characters.");
  }
  const files = flags["bootstrap-file"] || flags["community-file"];
  if ([origin, flags.from, files].filter(Boolean).length !== 1 || (offline && origin)) {
    throw new Error("Choose one HTTPS origin, --from folder or file pair. --offline needs saved input.");
  }
  if (!release && (flags.keystore || flags.alias)) throw new Error("Only build and update take signing options.");
  const prior = flags.from ? previous(flags.from) : undefined;
  if (kind === "update" && prior?.recovered && !flags.icon) throw new Error("Supply --icon with your original logo to update a recovered app.");
  if (kind === "update" && !prior?.signed) throw new Error("Use update --from with the previous signed release.");
  if (prior?.signed && kind !== "update") throw new Error("Use update to keep the previous release signing and version history.");
  const explicitSupport = !!(flags["support-url"] || prior?.support);
  const explicitPrivacy = !!(flags["privacy-url"] || prior?.privacy);
  if (release && !(explicitSupport && explicitPrivacy)) {
    throw new Error("Provide --support-url and --privacy-url for the Android app. Review the actual pages before publishing.");
  }
  if (release && !flags.keystore) throw new Error("Choose --keystore /path/to/upload.p12. See README.md to create one.");
  if (release && files && !offline) throw new Error("Use the live origin for release or choose --offline for local fixtures.");
  if (kind !== "init") doctor();
  const work = mkdtempSync(join(tmpdir(), "android-launch-"));
  try {
    const result = join(work, "result");
    mkdirSync(result);
    const live = release && !offline;
    const { app, iconSha256, postCount } = await prepareProject(work, result, flags, origin, prior,
      kind === "update", live);
    if (live) await checkPages(app);
    if (offline) console.error("Offline mode skips live community and page checks. The Gradle wrapper needs a local cache.");
    if (!explicitPrivacy || !explicitSupport) console.error("Review the trial links. Supply both support and privacy URLs for release.");
    const key = release ? await signingKey(flags.keystore!, flags.alias ?? "upload", password) : undefined;
    if (prior?.signed && key?.fingerprint !== prior.fingerprint) {
      throw new Error("Signing certificate differs from the previous release. Use the original key.");
    }

    const input = join(result, "input/community-app.json");
    const project = join(kind === "init" ? result : work, "project");
    let inputPath = input;
    if (kind === "test") {
      const temp = join(work, "trial");
      cpSync(dirname(input), temp, { recursive: true });
      inputPath = join(temp, "community-app.json");
      writeFileSync(inputPath, json(trial(app)));
    }
    scaffoldCommunityApp({ inputPath, outDir: project, platforms: ["android"] });
    const { receipt } = verifyScaffoldOutput(project);
    const built = kind === "init" ? undefined : assemble(project, result, offline, key, cli.bundle);
    const publicFiles = release && built?.signingCertSha256
      ? writeSite(result, app, { apkSha256: built.apkSha256, signingCertSha256: built.signingCertSha256 }, notes, live)
      : undefined;
    if (release && !publicFiles) throw new Error("Cannot prepare the direct release.");
    const record = {
      schema, kind, ...identity(app), sourceCommit: app.sourceCommit,
      suggestedPlayTitle: fitLabel(app.displayName, 30),
      versionName: app.android.versionName, versionCode: app.android.versionCode,
      androidTemplateDigest: receipt.androidTemplateDigest, inputSha256: sha256(input), iconSha256,
      explicitSupport, explicitPrivacy, liveReleaseChecks: live, postCount, ...built, publicFiles,
    };
    writeFileSync(join(result, "record.json"), json(record));
    if (release) await verifySite(result, false);
    const summary = json(record);
    writeFileSync(join(result, "SUBMISSION.md"), checklist(release, live, explicitSupport && explicitPrivacy)
      + "\n## Build record\n\n```json\n" + summary + "```\n");
    mkdirSync(dirname(out), { recursive: true });
    mkdirSync(out);
    try {
      for (const file of readdirSync(result)) {
        cpSync(join(result, file), join(out, file), { recursive: true, force: false, errorOnExist: true });
      }
    } catch (e) {
      rmSync(out, { recursive: true, force: true });
      throw e;
    }
    console.log(app.displayName + " • " + receipt.androidApplicationId + " • " + app.android.versionName +
      " (" + app.android.versionCode + ")\nSaved " + out);
    if (kind === "init") console.log("Open project/android in Android Studio.");
    else if (release) {
      console.log("Signed and checked the release. Only public/ is for distribution.");
      if (!live) console.error("Rehearsal only. Repeat online with live community checks before sharing.");
      if (!app.android.downloadUrl) console.error("No --download-url configured. Share the download page directly with listeners.");
    }
    else console.log("Install on a connected test phone with adb install -r " + "'" + join(out, "app-test.apk").replaceAll("'", "'\\''") + "'");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error: Error) => {
  const hints: Record<string,string> = {
    invalid_android_application_id: "Choose --android-app-id with at least three lowercase reverse-DNS segments.",
    invalid_android_version: "Choose --version-name in the form 1.2.3.",
    invalid_display_name: "Use --display-name with up to 40 characters and no special delimiters.",
    invalid_short_name: "Use --short-name with up to 16 characters.",
    invalid_legal_url: "Supply public HTTPS support and privacy URLs.",
    invalid_canonical_origin: "Supply the HTTPS origin without a path.",
    "fetch failed": "Check the domain, connection and public HTTPS certificate.",
  };
  console.error("Android setup failed. " + (hints[error.message] ?? error.message));
  process.exitCode = 1;
});
